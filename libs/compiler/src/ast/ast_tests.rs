#[cfg(test)]
mod tests {
  use crate::ast::{Ast, FragmentTarget, SourceTarget};
  use crate::internal::config::{AstConfigOptions, ResolveConflictStrategy};
  use serde_json::Value;

  const SAMPLE_CONTRACT: &str = r#"
pragma solidity ^0.8.13;

contract Sample {
  uint256 internal stored;

  function read() internal view returns (uint256) {
    return stored;
  }
}
"#;

  const SHADOW_FRAGMENT: &str =
    r#"function expose() external view returns (uint256) { return stored; }"#;

  fn contains_contract(unit: &Value, name: &str) -> bool {
    unit["nodes"]
      .as_array()
      .unwrap()
      .iter()
      .filter_map(|node| node.as_object())
      .any(|node| node.get("name").and_then(Value::as_str) == Some(name))
  }

  fn json_contains_value(value: &Value, key: &str, expected: &str) -> bool {
    match value {
      Value::Object(map) => {
        if map
          .get(key)
          .and_then(Value::as_str)
          .map(|value| value == expected)
          .unwrap_or(false)
        {
          return true;
        }
        map
          .values()
          .any(|child| json_contains_value(child, key, expected))
      }
      Value::Array(items) => items
        .iter()
        .any(|child| json_contains_value(child, key, expected)),
      _ => false,
    }
  }

  fn find_function<'a>(unit: &'a Value, name: &str) -> Option<&'a Value> {
    let nodes = unit.get("nodes")?.as_array()?;
    for node in nodes {
      if node.get("nodeType")?.as_str()? != "ContractDefinition" {
        continue;
      }
      let contract_nodes = node.get("nodes")?.as_array()?;
      for member in contract_nodes {
        if member.get("nodeType")?.as_str()? == "FunctionDefinition"
          && member.get("name")?.as_str()? == name
        {
          return Some(member);
        }
      }
    }
    None
  }

  #[test]
  fn from_source_parses_contract_definition() {
    let mut ast = Ast::new(None).expect("create ast");
    ast
      .from_source(SourceTarget::Text(SAMPLE_CONTRACT.into()), None)
      .expect("load source");
    let unit = ast.source_unit().expect("loaded ast");
    let json = unit.clone();
    assert!(contains_contract(&json, "Sample"));
  }

  #[test]
  fn inject_shadow_adds_fragment_functions() {
    let mut ast = Ast::new(None).expect("create ast");
    ast
      .from_source(SourceTarget::Text(SAMPLE_CONTRACT.into()), None)
      .expect("load source");
    ast
      .inject_shadow(FragmentTarget::Text(SHADOW_FRAGMENT.into()), None)
      .expect("inject fragment");

    let unit = ast.source_unit().expect("loaded ast");
    let json = unit.clone();
    assert!(json_contains_value(&json, "name", "expose"));
  }

  #[test]
  fn expose_internal_members_updates_visibility() {
    let mut ast = Ast::new(None).expect("create ast");
    ast
      .from_source(SourceTarget::Text(SAMPLE_CONTRACT.into()), None)
      .expect("load source");

    ast
      .expose_internal_variables(None)
      .expect("expose variables");
    ast
      .expose_internal_functions(None)
      .expect("expose functions");

    let unit = ast.source_unit().expect("loaded ast");
    let json = unit.clone();
    assert!(json_contains_value(&json, "visibility", "public"));
  }

  #[test]
  fn validate_compiles_without_errors() {
    let mut ast = Ast::new(None).expect("create ast");
    ast
      .from_source(SourceTarget::Text(SAMPLE_CONTRACT.into()), None)
      .expect("load source");
    ast.validate().expect("validate ast");
  }

  #[test]
  fn inject_shadow_at_edges_instruments_function() {
    let mut ast = Ast::new(None).expect("create ast");
    ast
      .from_source(SourceTarget::Text(SAMPLE_CONTRACT.into()), None)
      .expect("load source");

    ast
      .inject_shadow_at_edges(
        "read()",
        &["require(true);".to_string()],
        &["require(true);".to_string()],
        None,
      )
      .expect("inject edges");

    let unit = ast.source_unit().expect("loaded ast");
    let function = find_function(unit, "read").expect("read function");
    let body = function
      .get("body")
      .and_then(|value| value.as_object())
      .expect("function body");

    let statements = body
      .get("statements")
      .and_then(|value| value.as_array())
      .expect("statements list");

    let mut expression_statements = 0;
    if let Some(first) = statements.first() {
      assert_eq!(
        first.get("nodeType").and_then(|value| value.as_str()),
        Some("ExpressionStatement"),
        "expected before statements to be prepended"
      );
    }

    for statement in statements {
      if statement.get("nodeType").and_then(|value| value.as_str()) == Some("ExpressionStatement") {
        expression_statements += 1;
      }
    }

    assert!(
      expression_statements >= 2,
      "expected instrumentation statements to be injected"
    );
  }

  #[test]
  fn inject_shadow_at_edges_requires_signature_when_ambiguous() {
    const AMBIGUOUS_CONTRACT: &str = r#"
pragma solidity ^0.8.13;

contract Ambiguous {
  function call(uint256 value) public pure returns (uint256) {
    return value;
  }

  function call(address target) public pure returns (address) {
    return target;
  }
}
"#;

    let mut ast = Ast::new(None).expect("create ast");
    ast
      .from_source(SourceTarget::Text(AMBIGUOUS_CONTRACT.into()), None)
      .expect("load source");

    let result = ast.inject_shadow_at_edges("call", &["uint256 __a = 1;".to_string()], &[], None);
    assert!(result.is_err(), "expected ambiguous name to error");
  }

  #[test]
  fn inject_shadow_at_edges_rejects_inline_assembly() {
    const ASSEMBLY_CONTRACT: &str = r#"
pragma solidity ^0.8.13;

contract WithAssembly {
  function useAsm(uint256 value) public pure returns (uint256 result) {
    assembly {
      result := add(value, 1)
    }
  }
}
"#;

    let mut ast = Ast::new(None).expect("create ast");
    ast
      .from_source(SourceTarget::Text(ASSEMBLY_CONTRACT.into()), None)
      .expect("load source");

    let result = ast.inject_shadow_at_edges(
      "useAsm(uint256)",
      &["uint256 __before = value;".to_string()],
      &[],
      None,
    );

    assert!(
      result.is_err(),
      "expected inline assembly instrumentation to fail"
    );
  }

  #[test]
  fn inject_shadow_at_edges_errors_on_missing_function() {
    let mut ast = Ast::new(None).expect("create ast");
    ast
      .from_source(SourceTarget::Text(SAMPLE_CONTRACT.into()), None)
      .expect("load source");

    let result =
      ast.inject_shadow_at_edges("missing()", &["uint256 __x = 0;".to_string()], &[], None);

    assert!(result.is_err(), "expected missing function to error");
  }

  const TYPED_CONTRACT: &str = r#"
contract Dep {}

contract Typed {
  uint256 constant N = 2;
  struct P { uint256 a; }
  enum E { A, B }
  type U is uint256;

  function target(P memory) internal {}
  function target(E) internal {}
  function target(U) internal {}
  function target(Dep) internal {}
  function target(uint256[2] memory) internal {}
  function target(uint256[3] memory) internal {}
  function target(uint256[N * 2 + 1] memory) internal {}
  function target(uint256[] memory) internal {}
  function target(P[2][] memory) internal {}
  function target(mapping(address owner => uint256 balance) storage) internal {}
  function target(function(uint256 value) external returns (bool)) internal {}
}
"#;

  const TYPED_PARAMETERS: [&str; 11] = [
    "P memory",
    "E",
    "U",
    "Dep",
    "uint[2] memory",
    "uint256[3] memory",
    "uint256[N * 2 + 1] memory",
    "uint256[] memory",
    "P[2][] memory",
    "mapping(address => uint256) storage",
    "function(uint value) external returns (bool)",
  ];

  fn load(source: &str, validated: bool) -> Ast {
    let mut ast = Ast::new(None).expect("create ast");
    ast
      .from_source(SourceTarget::Text(source.into()), None)
      .expect("load source");
    if validated {
      ast.validate().expect("source is valid");
    }
    ast
  }

  fn functions(ast: &Ast) -> Vec<Value> {
    ast.source_unit().expect("loaded ast")["nodes"]
      .as_array()
      .expect("source nodes")
      .iter()
      .filter_map(|node| node["nodes"].as_array())
      .flatten()
      .filter(|node| node["nodeType"] == "FunctionDefinition")
      .cloned()
      .collect()
  }

  fn indices_with_statements(ast: &Ast) -> Vec<usize> {
    functions(ast)
      .iter()
      .enumerate()
      .filter(|(_, function)| {
        function["body"]["statements"]
          .as_array()
          .is_some_and(|statements| !statements.is_empty())
      })
      .map(|(idx, _)| idx)
      .collect()
  }

  #[test]
  fn edge_selector_matches_exactly_its_own_overload() {
    for validated in [false, true] {
      for (idx, parameter) in TYPED_PARAMETERS.iter().enumerate() {
        let mut ast = load(TYPED_CONTRACT, validated);
        ast
          .inject_shadow_at_edges(
            &format!("target({parameter})"),
            &["require(true);".to_string()],
            &[],
            None,
          )
          .unwrap_or_else(|err| panic!("{parameter} (validated={validated}): {err}"));
        assert_eq!(indices_with_statements(&ast), [idx], "{parameter}");
        ast.validate().expect("instrumented contract is valid");
      }
    }
  }

  #[test]
  fn replace_swaps_exactly_the_matching_overload() {
    for validated in [false, true] {
      for (idx, parameter) in TYPED_PARAMETERS.iter().enumerate() {
        let mut ast = load(TYPED_CONTRACT, validated);
        let options = AstConfigOptions {
          resolve_conflict_strategy: Some(ResolveConflictStrategy::Replace),
          ..Default::default()
        };
        ast
          .inject_shadow(
            FragmentTarget::Text(format!(
              "function target({parameter}) internal {{ require(true); }}"
            )),
            Some(options),
          )
          .expect("inject replacement");
        assert_eq!(
          functions(&ast).len(),
          TYPED_PARAMETERS.len(),
          "{parameter} (validated={validated})"
        );
        assert_eq!(indices_with_statements(&ast), [idx], "{parameter}");
        ast.validate().expect("replaced contract is valid");
      }
    }
  }

  #[test]
  fn after_hooks_may_declare_locals_on_every_exit_path() {
    const HOOK: &str = "uint256 seen = stored; emit Seen(seen);";
    for body in [
      "stored = x;",
      "return x;",
      "stored = x; return x;",
      "if (x > 1) return 1; return x;",
      "if (x > 1) { return 1; } else { return 2; }",
      "while (x > 1) { return x; } return 0;",
      "unchecked { return x + 1; }",
    ] {
      let source = format!(
        "contract Hooked {{ uint256 stored; event Seen(uint256 value); \
         function run(uint256 x) public returns (uint256) {{ {body} }} }}"
      );
      let mut ast = load(&source, false);
      ast
        .inject_shadow_at_edges(
          "run(uint256)",
          &["uint256 entry = stored;".to_string()],
          &[HOOK.to_string(), "require(seen >= entry);".to_string()],
          None,
        )
        .expect("inject hooks");
      ast
        .validate()
        .unwrap_or_else(|err| panic!("body `{body}`: {err}"));
    }
  }

  #[test]
  fn expose_internal_functions_leaves_external_functions_untouched() {
    const SOURCE: &str = r#"
interface IThing { function ping() external; }

contract Thing is IThing {
  function ping() external {}
  function open() public {}
  function inner() internal {}
  function hidden() private {}
  receive() external payable {}
  fallback() external payable {}
}
"#;
    let mut ast = load(SOURCE, false);
    ast
      .expose_internal_functions(None)
      .expect("expose functions");
    let visibilities: Vec<String> = functions(&ast)
      .iter()
      .map(|function| function["visibility"].as_str().unwrap().to_string())
      .collect();
    assert_eq!(
      visibilities,
      ["external", "external", "public", "public", "public", "external", "external"]
    );
    ast.validate().expect("exposed contract is valid");
  }
}
