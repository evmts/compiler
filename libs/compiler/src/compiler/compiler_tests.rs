use crate::Compiler;

#[cfg(test)]
mod tests {
  use crate::compiler::{SourceTarget, SourceValue};
  use crate::Compiler;
  use std::collections::BTreeMap;
  use std::path::{Path, PathBuf};
  use tempfile::tempdir;

  const SAMPLE_SOURCE: &str = r#"pragma solidity ^0.8.13;

contract Sample {
  function greet() public pure returns (string memory) {
    return "hello";
  }
}
"#;

  fn fixture(path: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
      .join("test/fixtures")
      .join(path)
  }

  #[test]
  fn compile_inline_source_produces_artifact() {
    let compiler = Compiler::new(None).expect("compiler");
    let output = compiler
      .compile_source(SourceTarget::Text(SAMPLE_SOURCE.into()), None)
      .expect("compile inline");
    assert!(!output.artifacts.is_empty());
    assert!(output
      .artifact
      .as_ref()
      .and_then(|entry| entry.contracts.get("Sample"))
      .is_some());
  }

  #[test]
  fn compile_sources_accepts_btreemap() {
    let compiler = Compiler::new(None).expect("compiler");
    let mut sources = BTreeMap::new();
    sources.insert(
      "Sample.sol".to_string(),
      SourceValue::Text("contract Sample { function id() public {} }".into()),
    );
    let output = compiler
      .compile_sources(sources, None)
      .expect("compile sources");
    assert!(!output.artifacts.is_empty());
  }

  #[test]
  fn compile_files_reads_from_disk() {
    let compiler = Compiler::new(None).expect("compiler");
    let path = fixture("contracts/InlineExample.sol");
    let output = compiler
      .compile_files(vec![path], None)
      .expect("compile file");
    assert!(!output.artifacts.is_empty());
  }

  #[test]
  fn get_paths_returns_synthetic_layout() {
    let compiler = Compiler::new(None).expect("compiler");
    let paths = compiler.get_paths().expect("paths");
    assert!(Path::new(&paths.cache).parent().unwrap().exists());
    assert!(paths.virtual_sources.is_some());
  }

  #[test]
  fn from_root_uses_explicit_directory() {
    let temp = tempdir().expect("temp dir");
    let compiler = Compiler::from_root(temp.path(), None).expect("compiler");
    let paths = compiler.get_paths().expect("paths");
    let expected = temp.path().canonicalize().expect("canonical root");
    let actual = Path::new(&paths.root)
      .canonicalize()
      .expect("canonical paths root");
    assert_eq!(actual, expected);
  }

  #[test]
  fn from_hardhat_root_compiles_project() {
    let root = fixture("hardhat-project");
    let compiler = Compiler::from_hardhat_root(&root, None).expect("compiler");
    let output = compiler.compile_project(None).expect("compile project");
    assert!(!output.artifacts.is_empty());
  }

  #[test]
  fn from_foundry_root_compiles_project() {
    let root = fixture("foundry-project");
    let compiler = Compiler::from_foundry_root(&root, None).expect("compiler");
    let output = compiler.compile_project(None).expect("compile project");
    assert!(!output.artifacts.is_empty());
  }
}

#[test]
fn inline_sources_populate_artifacts_in_synthetic_context() {
  let temp_dir = tempfile::tempdir().expect("tempdir");
  let compiler = Compiler::from_root(temp_dir.path(), None).expect("compiler");

  let output = compiler
    .compile_source(
      crate::compiler::SourceTarget::Text(
        "pragma solidity ^0.8.0; contract InlineExample { function f() external {} }".into(),
      ),
      None,
    )
    .expect("compile");

  assert!(
    !output.artifacts.is_empty() || output.artifact.is_some(),
    "expected artifacts, got none"
  );
}

#[test]
fn sources_populate_artifacts_in_synthetic_context() {
  let temp_dir = tempfile::tempdir().expect("tempdir");
  let compiler = Compiler::from_root(temp_dir.path(), None).expect("compiler");

  let mut sources = std::collections::BTreeMap::new();
  sources.insert(
    "Sample.sol".to_string(),
    crate::compiler::SourceValue::Text("contract Sample { function id() public {} }".into()),
  );
  let output = compiler.compile_sources(sources, None).expect("compile");
  assert!(!output.artifacts.is_empty());
  assert!(output.artifact.is_some());
  assert!(output
    .artifact
    .as_ref()
    .unwrap()
    .contracts
    .contains_key("Sample"));
}

mod solc_version_selection {
  use crate::compiler::output::CompileOutput;
  use crate::compiler::{SourceTarget, SourceValue};
  use crate::internal::config::CompilerConfigOptions;
  use crate::Compiler;
  use std::fs;
  use std::path::Path;
  use tempfile::tempdir;

  const OLDER: &str = "0.8.29";
  const NEWER: &str = "0.8.30";
  const ANY_0_8: &str = "pragma solidity ^0.8.0; contract Any {}";
  const ONLY_OLDER: &str = "pragma solidity =0.8.29; contract Older {}";
  const ONLY_NEWER: &str = "pragma solidity =0.8.30; contract Newer {}";

  fn request(version: &str) -> Option<CompilerConfigOptions> {
    let mut options = CompilerConfigOptions::default();
    options.solc.version = Some(version.parse().expect("version"));
    Some(options)
  }

  fn write(path: &Path, contents: &str) {
    fs::create_dir_all(path.parent().expect("parent")).expect("create dir");
    fs::write(path, contents).expect("write file");
  }

  /// The distinct solc releases that produced `output`, oldest first.
  fn versions(output: &CompileOutput) -> Vec<String> {
    let mut versions: Vec<_> = output
      .artifacts
      .values()
      .filter_map(|entry| entry.solc_version.as_ref())
      .map(|version| format!("{}.{}.{}", version.major, version.minor, version.patch))
      .collect();
    versions.sort();
    versions.dedup();
    versions
  }

  #[test]
  fn requested_version_compiles_a_source_map() {
    let temp = tempdir().expect("tempdir");
    let compiler = Compiler::from_root(temp.path(), request(OLDER)).expect("compiler");
    let sources = [("Any.sol".to_string(), SourceValue::Text(ANY_0_8.into()))];
    let output = compiler
      .compile_sources(sources.into(), None)
      .expect("compile");
    assert_eq!(versions(&output), [OLDER]);
  }

  #[test]
  fn per_call_version_applies_to_that_call_only() {
    let temp = tempdir().expect("tempdir");
    let compiler = Compiler::from_root(temp.path(), request(NEWER)).expect("compiler");
    // The calls share a workspace cache, which must not return the other release's artifact.
    for (options, expected) in [(None, NEWER), (request(OLDER), OLDER), (None, NEWER)] {
      let output = compiler
        .compile_source(SourceTarget::Text(ANY_0_8.into()), options)
        .expect("compile");
      assert_eq!(versions(&output), [expected]);
    }
  }

  #[test]
  fn requested_version_rejects_an_incompatible_pragma() {
    let temp = tempdir().expect("tempdir");
    let compiler = Compiler::from_root(temp.path(), request(OLDER)).expect("compiler");
    let error = compiler
      .compile_source(SourceTarget::Text(ONLY_NEWER.into()), None)
      .err()
      .expect("a release the caller did not request must not compile the source");
    assert!(error.to_string().contains("=0.8.30"), "{error}");
  }

  #[test]
  fn foundry_config_version_compiles_the_project() {
    let temp = tempdir().expect("tempdir");
    let config = "[profile.default]\nsolc_version = \"0.8.29\"\n";
    write(&temp.path().join("foundry.toml"), config);
    write(&temp.path().join("src/Any.sol"), ANY_0_8);
    let compiler = Compiler::from_foundry_root(temp.path(), None).expect("compiler");
    let output = compiler.compile_project(None).expect("compile");
    assert_eq!(versions(&output), [OLDER]);
  }

  #[test]
  fn requested_version_outranks_hardhat_build_info() {
    let temp = tempdir().expect("tempdir");
    write(&temp.path().join("contracts/Any.sol"), ANY_0_8);
    for version in [NEWER, OLDER] {
      let compiler = Compiler::from_hardhat_root(temp.path(), request(version)).expect("compiler");
      let output = compiler.compile_project(None).expect("compile");
      assert_eq!(versions(&output), [version]);
    }
  }

  #[test]
  fn hardhat_build_info_does_not_pin_a_mixed_version_project() {
    let temp = tempdir().expect("tempdir");
    write(&temp.path().join("contracts/Older.sol"), ONLY_OLDER);
    write(&temp.path().join("contracts/Newer.sol"), ONLY_NEWER);
    // The first pass writes the build info that the second pass infers its version from.
    for _ in 0..2 {
      let compiler = Compiler::from_hardhat_root(temp.path(), None).expect("compiler");
      let output = compiler.compile_project(None).expect("compile");
      assert_eq!(versions(&output), [OLDER, NEWER]);
    }
    let build_infos = fs::read_dir(temp.path().join("artifacts/build-info")).expect("build info");
    assert!(build_infos.count() > 0);
  }
}
