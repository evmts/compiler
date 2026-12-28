use serde_json::{json, Value};
use std::collections::HashMap;

use crate::internal::config::ResolveConflictStrategy;

use super::{error::AstError, utils};

const CONTRACT_DEFINITION: &str = "ContractDefinition";

pub fn find_instrumented_contract_index(
  unit: &Value,
  contract_name: Option<&str>,
) -> Result<usize, AstError> {
  let nodes = unit
    .get("nodes")
    .and_then(|value| value.as_array())
    .ok_or_else(|| AstError::InvalidContractStructure("Source unit has no nodes array".into()))?;

  let mut fallback: Option<usize> = None;

  for (idx, node) in nodes.iter().enumerate() {
    if node_type(node) != Some(CONTRACT_DEFINITION) {
      continue;
    }
    if let Some(target) = contract_name {
      let name = node_name(node).unwrap_or_default();
      if name == target {
        return Ok(idx);
      }
    } else {
      fallback = Some(idx);
    }
  }

  contract_name
    .map(|name| {
      Err(AstError::InvalidContractStructure(format!(
        "Contract '{}' not found",
        name
      )))
    })
    .unwrap_or_else(|| {
      fallback.ok_or_else(|| {
        AstError::InvalidContractStructure("No ContractDefinition found".to_string())
      })
    })
}

pub fn stitch_fragment_nodes_into_contract(
  target: &mut Value,
  contract_idx: usize,
  fragment_contract: &Value,
  max_target_id: i64,
  strategy: ResolveConflictStrategy,
) -> Result<(), AstError> {
  let target_contract = contract_mut_at(target, contract_idx)?;
  let fragment_nodes = fragment_contract
    .get("nodes")
    .and_then(|value| value.as_array())
    .ok_or_else(|| {
      AstError::InvalidContractStructure("Fragment contract missing nodes array".to_string())
    })?;

  let target_nodes = target_contract
    .get_mut("nodes")
    .and_then(|value| value.as_array_mut())
    .ok_or_else(|| {
      AstError::InvalidContractStructure("Target contract missing nodes array".to_string())
    })?;

  let mut next_id = max_target_id;

  match strategy {
    ResolveConflictStrategy::Safe => {
      for part in fragment_nodes {
        let cloned = utils::clone_with_new_ids(part, &mut next_id);
        target_nodes.push(cloned);
      }
      Ok(())
    }
    ResolveConflictStrategy::Replace => stitch_replace(target_nodes, fragment_nodes, &mut next_id),
  }
}

fn stitch_replace(
  target_nodes: &mut Vec<Value>,
  fragment_nodes: &[Value],
  next_id: &mut i64,
) -> Result<(), AstError> {
  let mut target_index_by_key: HashMap<ConflictKey, (usize, Vec<i64>)> = HashMap::new();

  for (idx, node) in target_nodes.iter().enumerate() {
    if let Some(key) = contract_part_key(node)? {
      let mut ids = Vec::new();
      collect_ids(node, &mut ids);
      target_index_by_key.insert(key, (idx, ids));
    }
  }

  let mut replacements: Vec<(usize, Vec<i64>, Value)> = Vec::new();
  let mut append_nodes: Vec<Value> = Vec::new();

  for node in fragment_nodes {
    let candidate = if let Some(key) = contract_part_key(node)? {
      if let Some((idx, ids)) = target_index_by_key.remove(&key) {
        replacements.push((idx, ids, node.clone()));
        continue;
      }
      node.clone()
    } else {
      node.clone()
    };
    append_nodes.push(candidate);
  }

  replacements.sort_by_key(|(idx, _, _)| *idx);

  for (idx, snapshot, mut replacement) in replacements {
    apply_id_snapshot(&mut replacement, &snapshot, next_id);
    if let Some(slot) = target_nodes.get_mut(idx) {
      *slot = replacement;
    } else {
      return Err(AstError::InvalidContractStructure(
        "Replacement index out of bounds".to_string(),
      ));
    }
  }

  for node in append_nodes {
    let cloned = utils::clone_with_new_ids(&node, next_id);
    target_nodes.push(cloned);
  }

  Ok(())
}

fn node_type(value: &Value) -> Option<&str> {
  value.get("nodeType").and_then(|value| value.as_str())
}

fn node_name(value: &Value) -> Option<&str> {
  value.get("name").and_then(|value| value.as_str())
}

fn contract_mut_at<'a>(unit: &'a mut Value, idx: usize) -> Result<&'a mut Value, AstError> {
  let nodes = unit
    .get_mut("nodes")
    .and_then(|value| value.as_array_mut())
    .ok_or_else(|| AstError::InvalidContractStructure("Source unit has no nodes array".into()))?;

  let Some(node) = nodes.get_mut(idx) else {
    return Err(AstError::InvalidContractStructure(
      "Invalid contract index".to_string(),
    ));
  };

  if node_type(node) != Some(CONTRACT_DEFINITION) {
    return Err(AstError::InvalidContractStructure(
      "Target index is not a contract definition".to_string(),
    ));
  }

  Ok(node)
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
enum ConflictKey {
  Function {
    name: String,
    signature: Vec<String>,
    kind: String,
  },
  Variable(String),
  Event(String),
  Error(String),
  Modifier(String),
  Struct(String),
  Enum(String),
  UserDefinedValueType(String),
}

fn contract_part_key(node: &Value) -> Result<Option<ConflictKey>, AstError> {
  match node_type(node) {
    Some("FunctionDefinition") => {
      let name = node_name(node).unwrap_or_default().to_string();
      let signature = function_signature(node)?;
      let kind = function_kind_tag(node);
      Ok(Some(ConflictKey::Function {
        name,
        signature,
        kind,
      }))
    }
    Some("VariableDeclaration") => {
      Ok(node_name(node).map(|name| ConflictKey::Variable(name.to_string())))
    }
    Some("EventDefinition") => Ok(node_name(node).map(|name| ConflictKey::Event(name.to_string()))),
    Some("ErrorDefinition") => Ok(node_name(node).map(|name| ConflictKey::Error(name.to_string()))),
    Some("ModifierDefinition") => {
      Ok(node_name(node).map(|name| ConflictKey::Modifier(name.to_string())))
    }
    Some("StructDefinition") => {
      Ok(node_name(node).map(|name| ConflictKey::Struct(name.to_string())))
    }
    Some("EnumDefinition") => Ok(node_name(node).map(|name| ConflictKey::Enum(name.to_string()))),
    Some("UserDefinedValueTypeDefinition") => {
      Ok(node_name(node).map(|name| ConflictKey::UserDefinedValueType(name.to_string())))
    }
    Some("UsingForDirective") => Ok(None),
    _ => Ok(None),
  }
}

pub(crate) fn function_signature(function: &Value) -> Result<Vec<String>, AstError> {
  let parameters = function
    .get("parameters")
    .and_then(|value| value.get("parameters"))
    .and_then(|value| value.as_array())
    .ok_or_else(|| {
      AstError::InvalidContractStructure(
        "FunctionDefinition parameters list is missing".to_string(),
      )
    })?;

  parameters
    .iter()
    .enumerate()
    .map(|(idx, param)| parameter_type_key(param, idx))
    .collect()
}

fn function_kind_tag(function: &Value) -> String {
  function
    .get("kind")
    .and_then(|value| value.as_str())
    .map(|kind| kind.to_string())
    .unwrap_or_else(|| "function".to_string())
}

fn parameter_type_key(param: &Value, idx: usize) -> Result<String, AstError> {
  if let Some(type_name) = param.get("typeName") {
    return serialise_normalised_type(type_name);
  }
  if let Some(identifier) = param
    .get("typeDescriptions")
    .and_then(|value| value.get("typeIdentifier"))
    .and_then(|value| value.as_str())
  {
    return Ok(identifier.to_string());
  }
  if let Some(type_string) = param
    .get("typeDescriptions")
    .and_then(|value| value.get("typeString"))
    .and_then(|value| value.as_str())
  {
    return Ok(type_string.to_string());
  }
  Ok(format!("__anon_parameter_{}", idx))
}

fn serialise_normalised_type(node: &Value) -> Result<String, AstError> {
  let mut clone = node.clone();
  normalise_type_node(&mut clone);
  serde_json::to_string(&clone).map_err(|err| AstError::JsonError(err.to_string()))
}

/// Fields that do not affect which type a node names: source positions, mapping labels, and the
/// annotations solc only adds once a unit has been analysed.
const NON_TYPE_FIELDS: [&str; 16] = [
  "id",
  "src",
  "nameLocation",
  "nameLocations",
  "keyName",
  "keyNameLocation",
  "valueName",
  "valueNameLocation",
  "referencedDeclaration",
  "typeDescriptions",
  "scope",
  "commonType",
  "isConstant",
  "isLValue",
  "isPure",
  "lValueRequested",
];

fn normalise_type_node(node: &mut Value) {
  match node {
    Value::Object(map) => {
      for key in NON_TYPE_FIELDS {
        map.remove(key);
      }
      if map.get("nodeType").and_then(Value::as_str) == Some("ElementaryTypeName") {
        if let Some(Value::String(name)) = map.get_mut("name") {
          match name.as_str() {
            "uint" => *name = "uint256".to_string(),
            "int" => *name = "int256".to_string(),
            _ => {}
          }
        }
      }
      for child in map.values_mut() {
        normalise_type_node(child);
      }
    }
    Value::Array(items) => {
      for item in items {
        normalise_type_node(item);
      }
    }
    _ => {}
  }
}

fn collect_ids(node: &Value, ids: &mut Vec<i64>) {
  match node {
    Value::Object(map) => {
      if let Some(Value::Number(num)) = map.get("id") {
        if let Some(id) = num.as_i64() {
          ids.push(id);
        }
      }
      for child in map.values() {
        collect_ids(child, ids);
      }
    }
    Value::Array(items) => {
      for item in items {
        collect_ids(item, ids);
      }
    }
    _ => {}
  }
}

fn apply_id_snapshot(node: &mut Value, snapshot: &[i64], next_id: &mut i64) {
  let mut cursor = 0usize;
  assign_ids_with_snapshot(node, snapshot, &mut cursor, next_id);
}

fn assign_ids_with_snapshot(
  node: &mut Value,
  snapshot: &[i64],
  cursor: &mut usize,
  next_id: &mut i64,
) {
  match node {
    Value::Object(map) => {
      if map.get("nodeType").is_some() {
        let replacement = if *cursor < snapshot.len() {
          let id = snapshot[*cursor];
          *cursor += 1;
          id
        } else {
          *next_id += 1;
          *next_id
        };
        map.insert("id".to_string(), json!(replacement));
      }
      for child in map.values_mut() {
        assign_ids_with_snapshot(child, snapshot, cursor, next_id);
      }
    }
    Value::Array(items) => {
      for item in items {
        assign_ids_with_snapshot(item, snapshot, cursor, next_id);
      }
    }
    _ => {}
  }
}

#[cfg(test)]
mod proptests {
  use super::*;
  use proptest::prelude::*;
  use std::collections::HashSet;

  fn elementary_type_pair() -> impl Strategy<Value = (&'static str, &'static str)> {
    prop_oneof![
      Just(("uint", "uint256")),
      Just(("uint256", "uint256")),
      Just(("int", "int256")),
      Just(("int256", "int256")),
      Just(("address", "address")),
      Just(("bool", "bool")),
      Just(("bytes32", "bytes32")),
      Just(("string", "string")),
      Just(("uint8", "uint8")),
    ]
  }

  fn make_param(type_name: Value, id: i64, src: &str, ref_decl: i64, param_name: &str) -> Value {
    json!({
      "nodeType": "VariableDeclaration",
      "id": id,
      "src": src,
      "name": param_name,
      "typeName": type_name,
      "typeDescriptions": {
        "typeIdentifier": format!("t_ignored_{}", id),
        "typeString": format!("ignored_{}", id)
      },
      "referencedDeclaration": ref_decl
    })
  }

  fn make_function_node(
    id: i64,
    name: &str,
    kind: &str,
    params: Vec<Value>,
    body_tag: i64,
  ) -> Value {
    json!({
      "nodeType": "FunctionDefinition",
      "id": id,
      "src": format!("{}:10:0", id),
      "name": name,
      "kind": kind,
      "parameters": {
        "nodeType": "ParameterList",
        "id": id + 1,
        "parameters": params
      },
      "body": {
        "nodeType": "Block",
        "id": id + 2,
        "statements": [
          { "nodeType": "ExpressionStatement", "id": id + 3, "tag": body_tag }
        ]
      }
    })
  }

  fn make_var_node(id: i64, name: &str, init_tag: i64) -> Value {
    json!({
      "nodeType": "VariableDeclaration",
      "id": id,
      "name": name,
      "initTag": init_tag
    })
  }

  fn collect_all_ids(node: &Value, ids: &mut Vec<i64>) {
    match node {
      Value::Object(map) => {
        if let Some(id) = map.get("id").and_then(Value::as_i64) {
          ids.push(id);
        }
        for child in map.values() {
          collect_all_ids(child, ids);
        }
      }
      Value::Array(items) => {
        for item in items {
          collect_all_ids(item, ids);
        }
      }
      _ => {}
    }
  }

  /// Canonical Solidity spelling plus the same type as solc emits it while only parsing and after
  /// analysis.
  fn type_name() -> impl Strategy<Value = (String, Value, Value)> {
    let leaf = prop_oneof![
      elementary_type_pair().prop_map(|(alias, canonical)| (
        canonical.to_string(),
        json!({ "nodeType": "ElementaryTypeName", "name": alias }),
        json!({ "nodeType": "ElementaryTypeName", "name": canonical }),
      )),
      prop_oneof![Just("P"), Just("E"), Just("Lib.P")].prop_map(|name| {
        let node = |location: &str| {
          json!({
            "nodeType": "UserDefinedTypeName",
            "pathNode": {
              "nodeType": "IdentifierPath",
              "name": name,
              "nameLocations": [location]
            }
          })
        };
        (name.to_string(), node("1:1:0"), node("7:1:0"))
      }),
    ];
    leaf.prop_recursive(3, 12, 2, |inner| {
      prop_oneof![
        (inner.clone(), proptest::option::of(1u8..4)).prop_map(
          |((name, parsed, analysed), length)| {
            let Some(length) = length else {
              return (
                format!("{name}[]"),
                json!({ "nodeType": "ArrayTypeName", "baseType": parsed }),
                json!({ "nodeType": "ArrayTypeName", "baseType": analysed }),
              );
            };
            let value = length.to_string();
            (
              format!("{name}[{length}]"),
              json!({
                "nodeType": "ArrayTypeName",
                "baseType": parsed,
                "length": { "nodeType": "Literal", "kind": "number", "value": value }
              }),
              json!({
                "nodeType": "ArrayTypeName",
                "baseType": analysed,
                "length": {
                  "nodeType": "Literal",
                  "kind": "number",
                  "value": value,
                  "isConstant": false,
                  "isLValue": false,
                  "isPure": true,
                  "lValueRequested": false
                }
              }),
            )
          }
        ),
        (elementary_type_pair(), inner).prop_map(
          |((alias, canonical), (name, parsed, analysed))| {
            let mapping = |key: &str, value: Value, label: &str, location: &str| {
              json!({
                "nodeType": "Mapping",
                "keyType": { "nodeType": "ElementaryTypeName", "name": key },
                "keyName": label,
                "keyNameLocation": location,
                "valueType": value,
                "valueName": label,
                "valueNameLocation": location
              })
            };
            (
              format!("mapping({canonical} => {name})"),
              mapping(alias, parsed, "", "-1:-1:-1"),
              mapping(canonical, analysed, "label", "9:5:0"),
            )
          }
        ),
      ]
    })
  }

  proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    #[test]
    fn signature_canonicalizes_aliases_and_ignores_ast_metadata(
      pairs in prop::collection::vec(elementary_type_pair(), 0..6),
      ids_a in prop::collection::vec(1i64..10_000, 6),
      ids_b in prop::collection::vec(10_001i64..20_000, 6),
      ref_a in 1i64..1000,
      ref_b in 1001i64..2000,
      wrap_array in any::<bool>(),
    ) {
      let mut params_a = Vec::with_capacity(pairs.len());
      let mut params_b = Vec::with_capacity(pairs.len());

      for (idx, (alias, canonical)) in pairs.iter().enumerate() {
        let mut type_a = json!({
          "nodeType": "ElementaryTypeName",
          "id": ids_a[idx],
          "src": format!("{}:4:0", ids_a[idx]),
          "name": alias,
          "referencedDeclaration": ref_a,
          "typeDescriptions": { "typeString": alias }
        });
        let mut type_b = json!({
          "nodeType": "ElementaryTypeName",
          "id": ids_b[idx],
          "src": format!("{}:9:1", ids_b[idx]),
          "name": canonical,
          "referencedDeclaration": ref_b,
          "typeDescriptions": { "typeString": canonical }
        });
        if wrap_array {
          type_a = json!({
            "nodeType": "ArrayTypeName",
            "id": ids_a[idx] + 50_000,
            "src": "1:2:0",
            "baseType": type_a
          });
          type_b = json!({
            "nodeType": "ArrayTypeName",
            "id": ids_b[idx] + 60_000,
            "src": "9:8:7",
            "baseType": type_b
          });
        }
        params_a.push(make_param(type_a, ids_a[idx] + 100_000, "0:1:0", ref_a, &format!("a{idx}")));
        params_b.push(make_param(type_b, ids_b[idx] + 200_000, "9:9:9", ref_b, &format!("b{idx}")));
      }

      let fn_a = make_function_node(1, "transfer", "function", params_a, 1);
      let fn_b = make_function_node(99, "transfer", "function", params_b, 2);

      let sig_a = function_signature(&fn_a).expect("sig a");
      let sig_b = function_signature(&fn_b).expect("sig b");
      prop_assert_eq!(sig_a.len(), pairs.len());
      prop_assert_eq!(sig_a, sig_b);
    }

    #[test]
    fn type_keys_match_exactly_when_the_types_do(a in type_name(), b in type_name()) {
      let key = |node: &Value| serialise_normalised_type(node).expect("type key");
      prop_assert_eq!(key(&a.1), key(&a.2));
      prop_assert_eq!(key(&a.1) == key(&b.2), a.0 == b.0);
    }

    #[test]
    fn signature_distinguishes_distinct_parameter_types_and_counts(
      prefix in prop::collection::vec(prop_oneof![Just("address"), Just("uint256"), Just("bool"), Just("bytes32")], 0..4),
      ty_a in prop_oneof![Just("address"), Just("uint256"), Just("bool"), Just("bytes32")],
      ty_b in prop_oneof![Just("address"), Just("uint256"), Just("bool"), Just("bytes32")],
    ) {
      let build = |types: &[&str]| {
        let params = types
          .iter()
          .enumerate()
          .map(|(i, t)| {
            make_param(
              json!({ "nodeType": "ElementaryTypeName", "name": t }),
              (i as i64) + 10,
              "0:0:0",
              0,
              "p",
            )
          })
          .collect();
        make_function_node(1, "overloaded", "function", params, 0)
      };

      let mut types_a = prefix.clone();
      types_a.push(ty_a);
      let mut types_b = prefix.clone();
      types_b.push(ty_b);

      let sig_prefix = function_signature(&build(&prefix)).expect("prefix sig");
      let sig_a = function_signature(&build(&types_a)).expect("sig a");
      let sig_b = function_signature(&build(&types_b)).expect("sig b");

      prop_assert_ne!(sig_prefix, sig_a.clone());
      if ty_a == ty_b {
        prop_assert_eq!(sig_a, sig_b);
      } else {
        prop_assert_ne!(sig_a, sig_b);
      }
    }

    #[test]
    fn stitch_safe_appends_all_fragment_nodes_with_fresh_unique_ids(
      target_vars in prop::collection::vec("[a-z]{3,8}", 0..5),
      frag_vars in prop::collection::vec("[a-z]{3,8}", 1..5),
    ) {
      let mut next_id = 10i64;
      let target_nodes: Vec<Value> = target_vars
        .iter()
        .enumerate()
        .map(|(i, name)| {
          next_id += 1;
          make_var_node(next_id, name, i as i64)
        })
        .collect();
      let max_target_id = next_id;

      let mut unit = json!({
        "nodeType": "SourceUnit",
        "id": 1,
        "nodes": [{
          "nodeType": "ContractDefinition",
          "id": 2,
          "name": "Target",
          "nodes": target_nodes.clone()
        }]
      });

      let fragment_nodes: Vec<Value> = frag_vars
        .iter()
        .enumerate()
        .map(|(i, name)| make_var_node((i as i64) + 1, name, 900 + i as i64))
        .collect();
      let fragment_contract = json!({
        "nodeType": "ContractDefinition",
        "id": 999,
        "name": "__AstFragment",
        "nodes": fragment_nodes
      });

      stitch_fragment_nodes_into_contract(
        &mut unit,
        0,
        &fragment_contract,
        max_target_id,
        ResolveConflictStrategy::Safe,
      )
      .expect("safe stitch");

      let result_nodes = unit["nodes"][0]["nodes"].as_array().expect("nodes array");
      prop_assert_eq!(result_nodes.len(), target_vars.len() + frag_vars.len());
      // Original target nodes remain untouched at the prefix.
      prop_assert_eq!(&result_nodes[..target_vars.len()], target_nodes.as_slice());

      // All IDs across the stitched SourceUnit are globally unique and new nodes exceed max_target_id.
      let mut all_ids = Vec::new();
      collect_all_ids(&unit, &mut all_ids);
      let unique: HashSet<i64> = all_ids.iter().copied().collect();
      prop_assert_eq!(all_ids.len(), unique.len());
      for appended in &result_nodes[target_vars.len()..] {
        prop_assert!(appended["id"].as_i64().expect("id") > max_target_id);
      }
    }

    #[test]
    fn stitch_replace_swaps_matching_signatures_and_preserves_overloads_and_id_uniqueness(
      override_uses_uint_alias in any::<bool>(),
      extra_fn_name in "[a-z]{4,9}",
      body_tag_override in 100i64..500,
      body_tag_extra in 501i64..900,
    ) {
      let fn_uint256 = make_function_node(
        10,
        "compute",
        "function",
        vec![make_param(json!({ "nodeType": "ElementaryTypeName", "name": "uint256" }), 14, "0:0:0", 0, "x")],
        1,
      );
      let fn_address = make_function_node(
        20,
        "compute",
        "function",
        vec![make_param(json!({ "nodeType": "ElementaryTypeName", "name": "address" }), 24, "0:0:0", 0, "a")],
        2,
      );
      let max_target_id = 30;
      let mut unit = json!({
        "nodeType": "SourceUnit",
        "id": 1,
        "nodes": [{
          "nodeType": "ContractDefinition",
          "id": 2,
          "name": "Target",
          "nodes": [fn_uint256, fn_address]
        }]
      });

      let override_ty = if override_uses_uint_alias { "uint" } else { "uint256" };
      let frag_override = make_function_node(
        1,
        "compute",
        "function",
        vec![make_param(json!({ "nodeType": "ElementaryTypeName", "name": override_ty }), 5, "0:0:0", 0, "y")],
        body_tag_override,
      );
      let frag_extra = make_function_node(
        50,
        &format!("extra_{extra_fn_name}"),
        "function",
        vec![],
        body_tag_extra,
      );
      let fragment_contract = json!({
        "nodeType": "ContractDefinition",
        "id": 999,
        "name": "__AstFragment",
        "nodes": [frag_override, frag_extra]
      });

      stitch_fragment_nodes_into_contract(
        &mut unit,
        0,
        &fragment_contract,
        max_target_id,
        ResolveConflictStrategy::Replace,
      )
      .expect("replace stitch");

      let nodes = unit["nodes"][0]["nodes"].as_array().expect("nodes");
      // 2 original overloads (first replaced in-place, second untouched) + 1 appended = 3
      prop_assert_eq!(nodes.len(), 3);
      // Slot 0 was replaced in place and reused its original top-level ID 10.
      prop_assert_eq!(nodes[0]["id"].as_i64(), Some(10));
      prop_assert_eq!(nodes[0]["body"]["statements"][0]["tag"].as_i64(), Some(body_tag_override));
      // Slot 1 overload compute(address) was NOT clobbered.
      prop_assert_eq!(nodes[1]["id"].as_i64(), Some(20));
      prop_assert_eq!(nodes[1]["body"]["statements"][0]["tag"].as_i64(), Some(2));
      // Slot 2 was appended with fresh IDs > max_target_id.
      prop_assert!(nodes[2]["id"].as_i64().expect("extra id") > max_target_id);
      prop_assert_eq!(nodes[2]["body"]["statements"][0]["tag"].as_i64(), Some(body_tag_extra));

      // All IDs across the entire stitched SourceUnit are strictly unique.
      let mut all_ids = Vec::new();
      collect_all_ids(&unit, &mut all_ids);
      let unique: HashSet<i64> = all_ids.iter().copied().collect();
      prop_assert_eq!(all_ids.len(), unique.len());
    }
  }
}

#[cfg(test)]
mod snapshot_properties {
  use super::*;
  use proptest::prelude::*;

  proptest! {
    #![proptest_config(ProptestConfig::with_cases(2048))]
    #[test]
    fn snapshot_prefix_and_fresh_suffix(saved in 0usize..64, size in 0usize..96) {
      let snapshot: Vec<_> = (0..saved as i64).map(|i| 100 - i).collect();
      let mut tree = json!(vec![json!({"nodeType": "Identifier", "id": -1}); size]);
      let mut high = 100;
      apply_id_snapshot(&mut tree, &snapshot, &mut high);
      for i in 0..size {
        let expected = if i < saved { 100 - i as i64 } else { 101 + (i - saved) as i64 };
        prop_assert_eq!(tree[i]["id"].as_i64(), Some(expected));
      }
      prop_assert_eq!(high, 100 + size.saturating_sub(saved) as i64);
    }
  }
}
