//! Links external library addresses into bytecode that solc emitted with placeholders.
//!
//! solc reports every unresolved library as byte offsets under `linkReferences`, and documents that
//! linking replaces the 20 bytes located at each offset. This module applies exactly those offsets
//! and refuses anything that does not look like a placeholder, so a stale or mismatched reference
//! fails instead of corrupting code.

use std::collections::{BTreeMap, BTreeSet};

use foundry_compilers::artifacts::{BytecodeObject, Offsets};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::core::ContractBytecode;

const ADDRESS_LENGTH: usize = 20;
/// solc wraps every placeholder, hashed or legacy, in a pair of underscores.
const PLACEHOLDER_MARKER: &[u8] = b"__";

/// Location of one library address placeholder in unlinked bytecode.
#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkReference {
  /// Zero-based byte offset where the library address begins.
  pub start: u32,
  /// Byte length of the placeholder. Solc always emits `20`.
  pub length: u32,
}

/// Placeholder locations keyed by library source path, then by library name.
pub type LinkReferences = BTreeMap<String, BTreeMap<String, Vec<LinkReference>>>;

/// Bytecode that cannot be deployed until its external libraries are linked.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlinkedBytecode {
  /// Compiler output prefixed with `0x`, with a placeholder in place of each library address.
  pub object: String,
  /// Placeholder locations reported by the compiler.
  #[serde(default)]
  pub link_references: LinkReferences,
}

impl UnlinkedBytecode {
  /// Capture the bytecode when it still contains placeholders. Linked bytecode returns `None`.
  pub fn from_object(
    object: &BytecodeObject,
    link_references: &BTreeMap<String, BTreeMap<String, Vec<Offsets>>>,
  ) -> Option<Self> {
    let text = object.as_str()?;
    let link_references = link_references
      .iter()
      .map(|(source, libraries)| {
        let libraries = libraries
          .iter()
          .map(|(name, offsets)| {
            let references = offsets
              .iter()
              .map(|offset| LinkReference {
                start: offset.start,
                length: offset.length,
              })
              .collect();
            (name.clone(), references)
          })
          .collect();
        (source.clone(), libraries)
      })
      .collect();

    Some(Self {
      object: format!("0x{}", text.strip_prefix("0x").unwrap_or(text)),
      link_references,
    })
  }

  fn link(&self, addresses: &ResolvedLibraries) -> Result<ContractBytecode, String> {
    let object = self.object.strip_prefix("0x").unwrap_or(&self.object);
    let mut code = object.as_bytes().to_vec();

    for (source, libraries) in &self.link_references {
      for (name, references) in libraries {
        let address = addresses
          .get(&(source.as_str(), name.as_str()))
          .ok_or_else(|| format!("No address was provided for library {source}:{name}."))?;
        let address_hex = hex::encode(address);
        for reference in references {
          write_address(&mut code, reference, &address_hex)
            .map_err(|reason| format!("Cannot link library {source}:{name}: {reason}"))?;
        }
      }
    }

    hex::decode(&code)
      .map(ContractBytecode::from_bytes)
      .map_err(|err| {
        format!("Bytecode is still not valid hex after linking every reference: {err}")
      })
  }
}

fn write_address(
  code: &mut [u8],
  reference: &LinkReference,
  address_hex: &str,
) -> Result<(), String> {
  let start = reference.start;
  if reference.length as usize != ADDRESS_LENGTH {
    return Err(format!(
      "the reference at byte {start} spans {} bytes instead of {ADDRESS_LENGTH}.",
      reference.length
    ));
  }

  let begin = start as usize * 2;
  let placeholder = code
    .get_mut(begin..begin + ADDRESS_LENGTH * 2)
    .ok_or_else(|| format!("the reference at byte {start} is outside the bytecode."))?;
  if !placeholder.starts_with(PLACEHOLDER_MARKER) || !placeholder.ends_with(PLACEHOLDER_MARKER) {
    return Err(format!("byte {start} does not hold a library placeholder."));
  }

  placeholder.copy_from_slice(address_hex.as_bytes());
  Ok(())
}

type LibraryKey<'a> = (&'a str, &'a str);
type ResolvedLibraries<'a> = BTreeMap<LibraryKey<'a>, [u8; ADDRESS_LENGTH]>;

/// A deployed library as named by the caller. `source` is absent for a bare library name.
#[derive(Clone, Debug, PartialEq, Eq)]
struct LibraryAddress {
  source: Option<String>,
  name: String,
  address: [u8; ADDRESS_LENGTH],
}

impl LibraryAddress {
  fn label(&self) -> String {
    match &self.source {
      Some(source) => format!("{source}:{}", self.name),
      None => self.name.clone(),
    }
  }
}

/// Library addresses supplied by the caller, parsed but not yet matched to a contract.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LibraryAddresses(Vec<LibraryAddress>);

impl LibraryAddresses {
  /// Accept `{ "Lib": "0x..." }`, `{ "src/Lib.sol:Lib": "0x..." }`, and the nested
  /// `{ "src/Lib.sol": { "Lib": "0x..." } }` form that solc uses for `settings.libraries`.
  pub fn from_json(value: &Value) -> Result<Self, String> {
    let entries = value.as_object().ok_or_else(|| {
      "Libraries must be an object that maps library names to addresses.".to_string()
    })?;

    let mut libraries = Vec::new();
    for (key, value) in entries {
      if let Some(nested) = value.as_object() {
        for (name, address) in nested {
          libraries.push(LibraryAddress {
            source: Some(key.clone()),
            name: name.clone(),
            address: parse_address(&format!("{key}:{name}"), address)?,
          });
        }
        continue;
      }

      let address = parse_address(key, value)?;
      // Library names never contain a colon, but Windows source paths do.
      let (source, name) = match key.rsplit_once(':') {
        Some((source, name)) => (Some(source.to_string()), name.to_string()),
        None => (None, key.clone()),
      };
      libraries.push(LibraryAddress {
        source,
        name,
        address,
      });
    }

    Ok(Self(libraries))
  }

  fn resolve<'a>(
    &self,
    contract: &str,
    required: &BTreeSet<LibraryKey<'a>>,
  ) -> Result<ResolvedLibraries<'a>, String> {
    let mut resolved = ResolvedLibraries::new();
    for library in &self.0 {
      let label = library.label();
      let matches: Vec<LibraryKey<'a>> = required
        .iter()
        .filter(|(source, name)| {
          *name == library.name
            && library
              .source
              .as_deref()
              .is_none_or(|wanted| wanted == *source)
        })
        .copied()
        .collect();

      let key = match matches.as_slice() {
        [key] => *key,
        [] if required.is_empty() => {
          return Err(format!(
            "Library {label} cannot be linked: {contract} has no unresolved library references."
          ))
        }
        [] => {
          return Err(format!(
            "Library {label} is not referenced by {contract}. It references {}.",
            describe(required.iter())
          ))
        }
        _ => {
          return Err(format!(
            "Library name {label} is ambiguous in {contract}. Use one of {}.",
            describe(matches.iter())
          ))
        }
      };

      if resolved.insert(key, library.address).is_some() {
        return Err(format!(
          "Library {}:{} was given more than one address.",
          key.0, key.1
        ));
      }
    }

    let missing: Vec<&LibraryKey<'a>> = required
      .iter()
      .filter(|key| !resolved.contains_key(*key))
      .collect();
    if !missing.is_empty() {
      return Err(format!(
        "Cannot link {contract}: no address was provided for {}.",
        describe(missing.into_iter())
      ));
    }

    Ok(resolved)
  }
}

fn describe<'k, 'a: 'k>(keys: impl Iterator<Item = &'k LibraryKey<'a>>) -> String {
  keys
    .map(|(source, name)| format!("{source}:{name}"))
    .collect::<Vec<_>>()
    .join(", ")
}

fn parse_address(label: &str, value: &Value) -> Result<[u8; ADDRESS_LENGTH], String> {
  let invalid = || {
    format!("Invalid address for library {label}: expected 0x followed by 40 hexadecimal digits.")
  };
  let digits = value
    .as_str()
    .and_then(|text| text.strip_prefix("0x"))
    .ok_or_else(invalid)?;
  let mut address = [0u8; ADDRESS_LENGTH];
  hex::decode_to_slice(digits, &mut address).map_err(|_| invalid())?;
  Ok(address)
}

/// Link the creation and deployed bytecode of one contract. Every reference in either object must be
/// resolved, and every supplied library must be referenced, before any bytecode is returned.
pub fn link_bytecode(
  contract: &str,
  creation: Option<&UnlinkedBytecode>,
  deployed: Option<&UnlinkedBytecode>,
  libraries: &LibraryAddresses,
) -> Result<(Option<ContractBytecode>, Option<ContractBytecode>), String> {
  let mut required = BTreeSet::new();
  for bytecode in [creation, deployed].into_iter().flatten() {
    if bytecode.link_references.is_empty() {
      return Err(format!(
        "{contract} contains library placeholders but no link references. Request evm.bytecode.linkReferences and evm.deployedBytecode.linkReferences in outputSelection."
      ));
    }
    for (source, names) in &bytecode.link_references {
      required.extend(names.keys().map(|name| (source.as_str(), name.as_str())));
    }
  }

  let resolved = libraries.resolve(contract, &required)?;
  let link = |bytecode: Option<&UnlinkedBytecode>| {
    bytecode
      .map(|bytecode| bytecode.link(&resolved))
      .transpose()
      .map_err(|reason| format!("Cannot link {contract}: {reason}"))
  };
  Ok((link(creation)?, link(deployed)?))
}

#[cfg(test)]
mod tests {
  use super::*;
  use proptest::prelude::*;
  use serde_json::json;

  const ADDRESS: &str = "0x00112233445566778899aabbccddeeff00112233";

  fn placeholder(fill: char) -> String {
    format!("__${}$__", fill.to_string().repeat(34))
  }

  fn reference(start: u32) -> LinkReference {
    LinkReference { start, length: 20 }
  }

  fn unlinked(object: String, entries: &[(&str, &str, Vec<LinkReference>)]) -> UnlinkedBytecode {
    let mut link_references = LinkReferences::new();
    for (source, name, references) in entries {
      link_references
        .entry(source.to_string())
        .or_default()
        .insert(name.to_string(), references.clone());
    }
    UnlinkedBytecode {
      object,
      link_references,
    }
  }

  fn link_one(bytecode: &UnlinkedBytecode, libraries: Value) -> Result<String, String> {
    let libraries = LibraryAddresses::from_json(&libraries)?;
    link_bytecode("Consumer", Some(bytecode), None, &libraries)
      .map(|(creation, _)| creation.expect("creation bytecode").to_hex())
  }

  #[test]
  fn replaces_the_twenty_bytes_at_each_reference() {
    let mark = placeholder('a');
    let bytecode = unlinked(
      format!("0x6001{mark}6002{mark}6003"),
      &[("Lib.sol", "Lib", vec![reference(2), reference(24)])],
    );
    let digits = &ADDRESS[2..];
    assert_eq!(
      link_one(&bytecode, json!({ "Lib": ADDRESS })).unwrap(),
      format!("0x6001{digits}6002{digits}6003")
    );
  }

  #[test]
  fn accepts_legacy_placeholders_that_spell_out_the_library_name() {
    let mark = format!("__{:_<36}__", "Lib.sol:Lib");
    let bytecode = unlinked(
      format!("0x73{mark}"),
      &[("Lib.sol", "Lib", vec![reference(1)])],
    );
    assert_eq!(
      link_one(&bytecode, json!({ "Lib.sol:Lib": ADDRESS })).unwrap(),
      format!("0x73{}", &ADDRESS[2..])
    );
  }

  #[test]
  fn splits_qualified_names_at_the_last_colon() {
    let bytecode = unlinked(
      format!("0x{}", placeholder('a')),
      &[("C:/src/Lib.sol", "Lib", vec![reference(0)])],
    );
    assert_eq!(
      link_one(&bytecode, json!({ "C:/src/Lib.sol:Lib": ADDRESS })).unwrap(),
      ADDRESS
    );
  }

  #[test]
  fn a_library_used_only_by_the_constructor_does_not_affect_deployed_code() {
    let creation = unlinked(
      format!("0x{}{}", placeholder('a'), placeholder('b')),
      &[
        ("A.sol", "A", vec![reference(0)]),
        ("B.sol", "B", vec![reference(20)]),
      ],
    );
    let deployed = unlinked(
      format!("0x{}", placeholder('b')),
      &[("B.sol", "B", vec![reference(0)])],
    );
    let other = "0xffffffffffffffffffffffffffffffffffffffff";
    let libraries = LibraryAddresses::from_json(&json!({ "A": ADDRESS, "B": other })).unwrap();
    let (creation, deployed) =
      link_bytecode("Consumer", Some(&creation), Some(&deployed), &libraries).unwrap();
    assert_eq!(
      creation.unwrap().to_hex(),
      format!("{ADDRESS}{}", &other[2..])
    );
    assert_eq!(deployed.unwrap().to_hex(), other);
  }

  #[test]
  fn refuses_references_that_do_not_point_at_a_placeholder() {
    let object = format!("0x6001{}6002", placeholder('a'));
    for (bad, message) in [
      (reference(1), "byte 1 does not hold a library placeholder"),
      (reference(3), "byte 3 does not hold a library placeholder"),
      (reference(5), "byte 5 is outside the bytecode"),
      (reference(u32::MAX), "is outside the bytecode"),
      (
        LinkReference {
          start: 2,
          length: 32,
        },
        "spans 32 bytes instead of 20",
      ),
    ] {
      let bytecode = unlinked(object.clone(), &[("Lib.sol", "Lib", vec![bad])]);
      let error = link_one(&bytecode, json!({ "Lib": ADDRESS })).unwrap_err();
      assert!(error.contains(message), "{error}");
    }
  }

  #[test]
  fn refuses_bytecode_with_a_placeholder_no_reference_covers() {
    let mark = placeholder('a');
    let bytecode = unlinked(
      format!("0x{mark}{mark}"),
      &[("Lib.sol", "Lib", vec![reference(0)])],
    );
    let error = link_one(&bytecode, json!({ "Lib": ADDRESS })).unwrap_err();
    assert!(error.contains("still not valid hex"), "{error}");

    let error = link_one(&unlinked(format!("0x{mark}"), &[]), json!({})).unwrap_err();
    assert!(error.contains("evm.bytecode.linkReferences"), "{error}");
  }

  #[test]
  fn names_missing_unknown_ambiguous_and_repeated_libraries() {
    let bytecode = unlinked(
      format!("0x{}{}", placeholder('a'), placeholder('b')),
      &[
        ("a/Lib.sol", "Lib", vec![reference(0)]),
        ("b/Lib.sol", "Lib", vec![reference(20)]),
      ],
    );
    for (libraries, message) in [
      (
        json!({ "a/Lib.sol:Lib": ADDRESS }),
        "Cannot link Consumer: no address was provided for b/Lib.sol:Lib.",
      ),
      (
        json!({}),
        "Cannot link Consumer: no address was provided for a/Lib.sol:Lib, b/Lib.sol:Lib.",
      ),
      (
        json!({ "Libb": ADDRESS }),
        "Library Libb is not referenced by Consumer. It references a/Lib.sol:Lib, b/Lib.sol:Lib.",
      ),
      (
        json!({ "Lib": ADDRESS }),
        "Library name Lib is ambiguous in Consumer. Use one of a/Lib.sol:Lib, b/Lib.sol:Lib.",
      ),
      (
        json!({ "a/Lib.sol:Lib": ADDRESS, "a/Lib.sol": { "Lib": ADDRESS } }),
        "Library a/Lib.sol:Lib was given more than one address.",
      ),
    ] {
      assert_eq!(link_one(&bytecode, libraries).unwrap_err(), message);
    }

    let libraries = LibraryAddresses::from_json(&json!({ "Lib": ADDRESS })).unwrap();
    assert_eq!(
      link_bytecode("Plain", None, None, &libraries).unwrap_err(),
      "Library Lib cannot be linked: Plain has no unresolved library references."
    );
  }

  #[test]
  fn rejects_malformed_addresses_instead_of_padding_them() {
    for bad in [
      json!("0x1234"),
      json!(&ADDRESS[2..]),
      json!(format!("{ADDRESS}00")),
      json!("0xzz112233445566778899aabbccddeeff00112233"),
      json!(7),
      json!(null),
    ] {
      let error = LibraryAddresses::from_json(&json!({ "Lib": bad })).unwrap_err();
      assert!(
        error.starts_with("Invalid address for library Lib:"),
        "{error}"
      );
    }
    assert!(LibraryAddresses::from_json(&json!([])).is_err());
  }

  proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    #[test]
    fn linking_changes_only_the_referenced_bytes(
      segments in prop::collection::vec(
        (prop::collection::vec(any::<u8>(), 0..48), 0usize..4),
        1..12,
      ),
      tail in prop::collection::vec(any::<u8>(), 0..48),
      addresses in prop::array::uniform4(prop::array::uniform20(any::<u8>())),
    ) {
      let names = ["A", "B", "C", "D"];
      let mut object = String::from("0x");
      let mut expected = Vec::new();
      let mut references = LinkReferences::new();
      let mut libraries = serde_json::Map::new();

      for (code, library) in &segments {
        object.push_str(&hex::encode(code));
        expected.extend_from_slice(code);
        let name = names[*library];
        references
          .entry(format!("{name}.sol"))
          .or_default()
          .entry(name.to_string())
          .or_default()
          .push(reference(expected.len() as u32));
        libraries.insert(
          name.to_string(),
          json!(format!("0x{}", hex::encode(addresses[*library]))),
        );
        object.push_str(&placeholder(['a', 'b', 'c', 'd'][*library]));
        expected.extend_from_slice(&addresses[*library]);
      }
      object.push_str(&hex::encode(&tail));
      expected.extend_from_slice(&tail);

      let bytecode = UnlinkedBytecode { object, link_references: references };
      let linked = link_one(&bytecode, Value::Object(libraries)).expect("link");
      prop_assert_eq!(linked, format!("0x{}", hex::encode(expected)));
    }

    #[test]
    fn a_shifted_reference_never_links(
      prefix in prop::collection::vec(any::<u8>(), 0..32),
      suffix in prop::collection::vec(any::<u8>(), 0..32),
      wrong in 0u32..96,
    ) {
      prop_assume!(wrong as usize != prefix.len());
      let object = format!("0x{}{}{}", hex::encode(&prefix), placeholder('a'), hex::encode(&suffix));
      let bytecode = unlinked(object, &[("Lib.sol", "Lib", vec![reference(wrong)])]);
      let linked = link_one(&bytecode, json!({ "Lib": ADDRESS }));
      prop_assert!(linked.is_err());
    }
  }
}
