use std::path::PathBuf;

use foundry_compilers::artifacts::{Settings, SolcInput, SolcLanguage, Source, Sources};
use foundry_compilers::solc::Solc;
use serde_json::{json, Map, Value};

use crate::internal::errors::{map_err_with_context, Error, Result};

use super::{
  orchestrator::AstOrchestrator,
  parser, stitcher,
  utils::{self},
};

#[derive(Debug)]
enum FunctionSelectorKind {
  Canonical {
    name: String,
    signature: Vec<String>,
  },
  Name(String),
  Fallback,
  Receive,
  Constructor,
}

pub fn inject_edges(
  unit: &mut Value,
  contract_idx: usize,
  selector: &str,
  before_snippets: &[String],
  after_snippets: &[String],
  solc: &Solc,
  settings: &Settings,
) -> Result<()> {
  if before_snippets.is_empty() && after_snippets.is_empty() {
    return Err(Error::new(
      "injectShadowAtEdges requires a `before` and/or `after` snippet.",
    ));
  }

  let mut next_id = utils::max_id(unit);

  let contract = contract_mut_at(unit, contract_idx)?;
  let selector_kind = parse_selector(selector, solc, settings)?;
  let function = resolve_function_mut(contract, &selector_kind)?;

  let body = function
    .get_mut("body")
    .ok_or_else(|| Error::new("Cannot instrument a function without an implementation"))?;

  if body.is_null() {
    return Err(Error::new(
      "Cannot instrument a function without an implementation",
    ));
  }

  ensure_no_inline_assembly(body)?;

  let before_statements = parse_statements(before_snippets, solc, settings)?;
  let after_statements = scope_declarations(parse_statements(after_snippets, solc, settings)?);

  if !before_statements.is_empty() || !after_statements.is_empty() {
    let statements = body
      .get_mut("statements")
      .and_then(|value| value.as_array_mut())
      .ok_or_else(|| Error::new("Function body missing statements array"))?;

    if !before_statements.is_empty() {
      let mut clones = clone_statements(&before_statements, &mut next_id);
      for (offset, statement) in clones.drain(..).enumerate() {
        statements.insert(offset, statement);
      }
    }

    if !after_statements.is_empty() {
      inject_after(statements, &after_statements, &mut next_id)?;
      let mut tail = clone_statements(&after_statements, &mut next_id);
      statements.append(&mut tail);
    }
  }

  Ok(())
}

fn parse_selector(
  signature: &str,
  solc: &Solc,
  settings: &Settings,
) -> Result<FunctionSelectorKind> {
  let trimmed = signature.trim();
  if trimmed.eq_ignore_ascii_case("fallback") {
    return Ok(FunctionSelectorKind::Fallback);
  }
  if trimmed.eq_ignore_ascii_case("receive") {
    return Ok(FunctionSelectorKind::Receive);
  }
  if trimmed.eq_ignore_ascii_case("constructor") {
    return Ok(FunctionSelectorKind::Constructor);
  }

  if let Some(open) = trimmed.find('(') {
    let close = trimmed
      .rfind(')')
      .ok_or_else(|| Error::new("Function signature must close with ')'."))?;
    if close < open {
      return Err(Error::new("Malformed function signature."));
    }
    let name = trimmed[..open].trim().to_string();
    let params = trimmed[open + 1..close].trim();
    let fragment = format!("function {}({}) external {{}}", name, params);
    let contract = map_err_with_context(
      AstOrchestrator::parse_fragment_contract(&fragment, solc, settings),
      "Failed to parse selector signature",
    )?;
    let function = first_function_definition(&contract)
      .ok_or_else(|| Error::new("Failed to parse function signature"))?;
    let signature = stitcher::function_signature(function)
      .map_err(|err| Error::new(format!("Failed to compute function signature: {}", err)))?;
    return Ok(FunctionSelectorKind::Canonical { name, signature });
  }

  Ok(FunctionSelectorKind::Name(trimmed.to_string()))
}

fn first_function_definition(contract: &Value) -> Option<&Value> {
  contract
    .get("nodes")
    .and_then(|value| value.as_array())
    .and_then(|nodes| {
      nodes.iter().find(|node| {
        node
          .get("nodeType")
          .and_then(|value| value.as_str())
          .map(|node_type| node_type == "FunctionDefinition")
          .unwrap_or(false)
      })
    })
}

fn resolve_function_mut<'a>(
  contract: &'a mut Value,
  selector: &FunctionSelectorKind,
) -> Result<&'a mut Value> {
  let nodes = contract
    .get_mut("nodes")
    .and_then(|value| value.as_array_mut())
    .ok_or_else(|| Error::new("Contract has no members to instrument"))?;

  let mut matches: Vec<usize> = Vec::new();

  for (idx, node) in nodes.iter().enumerate() {
    if node_type(node) != Some("FunctionDefinition") {
      continue;
    }
    match selector {
      FunctionSelectorKind::Fallback => {
        if matches!(function_kind(node), Some("fallback")) {
          matches.push(idx);
        }
      }
      FunctionSelectorKind::Receive => {
        if matches!(function_kind(node), Some("receive")) {
          matches.push(idx);
        }
      }
      FunctionSelectorKind::Constructor => {
        if matches!(function_kind(node), Some("constructor")) {
          matches.push(idx);
        }
      }
      FunctionSelectorKind::Canonical { name, signature } => {
        if node_name(node) == Some(name.as_str()) {
          let current_signature =
            stitcher::function_signature(node).map_err(|err| Error::new(err.to_string()))?;
          if &current_signature == signature {
            matches.push(idx);
          }
        }
      }
      FunctionSelectorKind::Name(name) => {
        if node_name(node) == Some(name.as_str()) {
          matches.push(idx);
        }
      }
    }
  }

  if matches.is_empty() {
    return Err(Error::new(
      "Target function not found for injectShadowAtEdges.",
    ));
  }

  if matches.len() > 1 {
    return Err(Error::new(
      "Function name is ambiguous. Please provide a full function signature.",
    ));
  }

  let idx = matches[0];
  nodes
    .get_mut(idx)
    .ok_or_else(|| Error::new("Invalid function index after resolution"))
}

fn ensure_no_inline_assembly(body: &Value) -> Result<()> {
  let statements = body
    .get("statements")
    .and_then(|value| value.as_array())
    .ok_or_else(|| Error::new("Function body missing statements array"))?;
  for statement in statements {
    ensure_no_inline_assembly_in_statement(statement)?;
  }
  Ok(())
}

fn ensure_no_inline_assembly_in_statement(statement: &Value) -> Result<()> {
  match node_type(statement) {
    Some("InlineAssembly") => Err(Error::new(
      "injectShadowAtEdges does not support functions that contain inline assembly.",
    )),
    Some("Block") | Some("UncheckedBlock") => {
      let statements = statement
        .get("statements")
        .and_then(|value| value.as_array())
        .ok_or_else(|| Error::new("Block missing statements array"))?;
      for child in statements {
        ensure_no_inline_assembly_in_statement(child)?;
      }
      Ok(())
    }
    Some("IfStatement") => {
      if let Some(true_body) = statement.get("trueBody") {
        ensure_no_inline_assembly_in_statement(true_body)?;
      }
      if let Some(false_body) = statement.get("falseBody") {
        ensure_no_inline_assembly_in_statement(false_body)?;
      }
      Ok(())
    }
    Some("WhileStatement") | Some("ForStatement") => {
      if let Some(body) = statement.get("body") {
        ensure_no_inline_assembly_in_statement(body)?;
      }
      Ok(())
    }
    Some("DoWhileStatement") => {
      if let Some(body) = statement.get("body") {
        ensure_no_inline_assembly_in_statement(body)?;
      }
      Ok(())
    }
    Some("TryStatement") => {
      if let Some(clauses) = statement.get("clauses").and_then(|value| value.as_array()) {
        for clause in clauses {
          if let Some(block) = clause.get("block") {
            ensure_no_inline_assembly_in_statement(block)?;
          }
        }
      }
      Ok(())
    }
    _ => Ok(()),
  }
}

fn parse_statements(snippets: &[String], solc: &Solc, settings: &Settings) -> Result<Vec<Value>> {
  if snippets.is_empty() {
    return Ok(Vec::new());
  }

  let joined = snippets
    .iter()
    .map(|snippet| snippet.trim())
    .filter(|snippet| !snippet.is_empty())
    .collect::<Vec<_>>();

  if joined.is_empty() {
    return Ok(Vec::new());
  }

  let mut fragment_lines = Vec::new();
  fragment_lines.push("  function __TevmShadow() internal {".to_string());
  fragment_lines.push(
    joined
      .iter()
      .map(|snippet| format!("    {}", snippet))
      .collect::<Vec<_>>()
      .join("\n"),
  );
  fragment_lines.push("  }".to_string());

  let fragment = fragment_lines.join("\n");

  let contract = parse_fragment_contract(&fragment, solc, settings)?;
  let function = first_function_definition(&contract)
    .ok_or_else(|| Error::new("Failed to parse instrumentation snippets"))?;
  let body = function
    .get("body")
    .ok_or_else(|| Error::new("Instrumentation snippet produced no body statements"))?;
  if body.is_null() {
    return Err(Error::new(
      "Instrumentation snippet produced no body statements.",
    ));
  }
  let statements = body
    .get("statements")
    .and_then(|value| value.as_array())
    .ok_or_else(|| Error::new("Instrumentation snippet missing statements array"))?;
  Ok(statements.to_vec())
}

/// `after` hooks are copied to every exit, so two copies can land in the same scope. Wrap hooks that
/// declare locals in their own block to keep the copies from redeclaring each other's names.
fn scope_declarations(statements: Vec<Value>) -> Vec<Value> {
  let declares_locals = statements
    .iter()
    .any(|statement| node_type(statement) == Some("VariableDeclarationStatement"));
  if !declares_locals {
    return statements;
  }
  vec![json!({ "nodeType": "Block", "src": "0:0:0", "statements": statements })]
}

fn clone_statements(statements: &[Value], next_id: &mut i64) -> Vec<Value> {
  statements
    .iter()
    .map(|statement| utils::clone_with_new_ids(statement, next_id))
    .collect()
}

fn inject_after(statements: &mut Vec<Value>, template: &[Value], next_id: &mut i64) -> Result<()> {
  let mut idx = 0;
  while idx < statements.len() {
    let node_type = node_type(&statements[idx]);
    match node_type {
      Some("Return") => {
        let clones = clone_statements(template, next_id);
        let len = clones.len();
        for (offset, clone) in clones.into_iter().enumerate() {
          statements.insert(idx + offset, clone);
        }
        idx += len + 1;
      }
      Some("Block") | Some("UncheckedBlock") => {
        let block_statements = statements[idx]
          .get_mut("statements")
          .and_then(|value| value.as_array_mut())
          .ok_or_else(|| Error::new("Block missing statements array"))?;
        inject_after(block_statements, template, next_id)?;
        idx += 1;
      }
      Some("IfStatement") => {
        if let Some(true_body) = statements[idx].get_mut("trueBody") {
          inject_into_block_or_statement(true_body, template, next_id)?;
        }
        if let Some(false_body) = statements[idx].get_mut("falseBody") {
          inject_into_block_or_statement(false_body, template, next_id)?;
        }
        idx += 1;
      }
      Some("WhileStatement") | Some("ForStatement") => {
        if let Some(body) = statements[idx].get_mut("body") {
          inject_into_block_or_statement(body, template, next_id)?;
        }
        idx += 1;
      }
      Some("DoWhileStatement") => {
        if let Some(body) = statements[idx].get_mut("body") {
          inject_into_block_or_statement(body, template, next_id)?;
        }
        idx += 1;
      }
      Some("TryStatement") => {
        if let Some(clauses) = statements[idx]
          .get_mut("clauses")
          .and_then(|value| value.as_array_mut())
        {
          for clause in clauses {
            if let Some(block) = clause.get_mut("block") {
              let block_statements = block
                .get_mut("statements")
                .and_then(|value| value.as_array_mut())
                .ok_or_else(|| Error::new("Try clause block missing statements array"))?;
              inject_after(block_statements, template, next_id)?;
            }
          }
        }
        idx += 1;
      }
      _ => {
        idx += 1;
      }
    }
  }
  Ok(())
}

fn inject_into_block_or_statement(
  node: &mut Value,
  template: &[Value],
  next_id: &mut i64,
) -> Result<()> {
  if node_type(node) == Some("Block") || node_type(node) == Some("UncheckedBlock") {
    let statements = node
      .get_mut("statements")
      .and_then(|value| value.as_array_mut())
      .ok_or_else(|| Error::new("Block missing statements array"))?;
    inject_after(statements, template, next_id)
  } else {
    ensure_block(node, next_id)?;
    let statements = node
      .get_mut("statements")
      .and_then(|value| value.as_array_mut())
      .ok_or_else(|| Error::new("Converted block missing statements array"))?;
    inject_after(statements, template, next_id)
  }
}

fn ensure_block(node: &mut Value, next_id: &mut i64) -> Result<()> {
  if node_type(node) == Some("Block") || node_type(node) == Some("UncheckedBlock") {
    return Ok(());
  }

  let original = std::mem::replace(node, Value::Null);
  let src = original
    .get("src")
    .cloned()
    .unwrap_or_else(|| Value::String("0:0:0".to_string()));

  *next_id += 1;

  let mut block_map = Map::new();
  block_map.insert("nodeType".to_string(), Value::String("Block".to_string()));
  block_map.insert("id".to_string(), Value::Number((*next_id).into()));
  block_map.insert("src".to_string(), src);
  block_map.insert("statements".to_string(), Value::Array(vec![original]));

  *node = Value::Object(block_map);
  Ok(())
}

fn parse_fragment_contract(fragment: &str, solc: &Solc, settings: &Settings) -> Result<Value> {
  let wrapped = parser::wrap_fragment_source(fragment);
  let mut sources = Sources::new();
  sources.insert(PathBuf::from("__AstFragment.sol"), Source::new(&wrapped));

  let mut input = SolcInput::new(SolcLanguage::Solidity, sources, settings.clone());
  input.sanitize(&solc.version);

  let compiler_output: Value = map_err_with_context(
    solc.compile_as(&input),
    "Failed to parse instrumented snippet",
  )?;

  let ast_value = compiler_output
    .get("sources")
    .and_then(|sources| sources.get("__AstFragment.sol"))
    .and_then(|entry| entry.get("ast"))
    .cloned()
    .ok_or_else(|| Error::new("Failed to extract AST"))?;

  let contract =
    parser::extract_fragment_contract(&ast_value).map_err(|err| Error::new(err.to_string()))?;
  Ok(contract)
}

fn contract_mut_at<'a>(unit: &'a mut Value, idx: usize) -> Result<&'a mut Value> {
  let nodes = unit
    .get_mut("nodes")
    .and_then(|value| value.as_array_mut())
    .ok_or_else(|| Error::new("Source unit has no nodes array"))?;
  let Some(node) = nodes.get_mut(idx) else {
    return Err(Error::new("Invalid contract index"));
  };
  if node_type(node) != Some("ContractDefinition") {
    return Err(Error::new("Target index is not a contract definition"));
  }
  Ok(node)
}

fn node_type(value: &Value) -> Option<&str> {
  value.get("nodeType").and_then(|value| value.as_str())
}

fn node_name(value: &Value) -> Option<&str> {
  value.get("name").and_then(|value| value.as_str())
}

fn function_kind(value: &Value) -> Option<&str> {
  value.get("kind").and_then(|value| value.as_str())
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::{ast::orchestrator::AstOrchestrator, internal::solc};
  use serde_json::json;

  fn find_default_solc() -> Option<Solc> {
    let version = solc::default_version().ok()?;
    Solc::find_svm_installed_version(&version).ok().flatten()
  }

  #[test]
  fn ensure_block_wraps_expression_statements() {
    let mut node = json!({
      "nodeType": "ExpressionStatement",
      "expression": { "nodeType": "Identifier", "name": "foo" }
    });
    let mut next_id = 0;
    ensure_block(&mut node, &mut next_id).expect("wrap into block");

    assert_eq!(node["nodeType"], "Block");
    assert!(node["id"].as_i64().is_some());
    let statements = node["statements"].as_array().expect("statements array");
    assert_eq!(statements.len(), 1);
    assert_eq!(statements[0]["expression"]["name"], "foo");
    assert_eq!(next_id, 1);
  }

  #[test]
  fn inject_after_inserts_template_before_returns() {
    let mut statements = vec![json!({ "nodeType": "Return" })];
    let template = vec![json!({
      "nodeType": "ExpressionStatement",
      "expression": { "nodeType": "Identifier", "name": "probe" }
    })];

    let mut next_id = 0;
    inject_after(&mut statements, &template, &mut next_id).expect("inject");

    assert_eq!(statements.len(), 2);
    assert_eq!(statements[0]["nodeType"], "ExpressionStatement");
    assert_eq!(statements[0]["expression"]["name"], "probe");
    assert_eq!(statements[1]["nodeType"], "Return");
    assert_eq!(next_id, 2);
  }

  #[test]
  fn ensure_no_inline_assembly_detects_assembly_nodes() {
    let block = json!({
      "nodeType": "Block",
      "statements": [
        { "nodeType": "InlineAssembly" }
      ]
    });

    let err = ensure_no_inline_assembly(&block);
    assert!(err.is_err());
  }

  #[test]
  fn inject_after_wraps_single_statement_do_while_return() {
    let mut statements = vec![json!({
      "nodeType": "DoWhileStatement",
      "body": { "nodeType": "Return", "src": "0:6:0" }
    })];
    let template = vec![json!({
      "nodeType": "ExpressionStatement",
      "expression": { "nodeType": "Identifier", "name": "afterHook" }
    })];

    let mut next_id = 10;
    inject_after(&mut statements, &template, &mut next_id).expect("inject into do-while");

    let body = &statements[0]["body"];
    assert_eq!(body["nodeType"], "Block");
    let body_stmts = body["statements"].as_array().expect("wrapped statements");
    assert_eq!(body_stmts.len(), 2);
    assert_eq!(body_stmts[0]["expression"]["name"], "afterHook");
    assert_eq!(body_stmts[1]["nodeType"], "Return");
  }

  #[test]
  fn inject_after_instruments_block_do_while_and_single_branch_if() {
    let mut statements = vec![
      json!({
        "nodeType": "DoWhileStatement",
        "body": {
          "nodeType": "Block",
          "statements": [{ "nodeType": "Return" }]
        }
      }),
      json!({
        "nodeType": "IfStatement",
        "trueBody": { "nodeType": "Return", "src": "0:6:0" },
        "falseBody": { "nodeType": "Return", "src": "7:6:0" }
      }),
    ];
    let template = vec![json!({
      "nodeType": "ExpressionStatement",
      "expression": { "nodeType": "Identifier", "name": "hook" }
    })];

    let mut next_id = 100;
    inject_after(&mut statements, &template, &mut next_id).expect("inject");

    assert_eq!(
      statements[0]["body"]["statements"]
        .as_array()
        .unwrap()
        .len(),
      2
    );
    assert_eq!(statements[1]["trueBody"]["nodeType"], "Block");
    assert_eq!(
      statements[1]["trueBody"]["statements"]
        .as_array()
        .unwrap()
        .len(),
      2
    );
    assert_eq!(statements[1]["falseBody"]["nodeType"], "Block");
    assert_eq!(
      statements[1]["falseBody"]["statements"]
        .as_array()
        .unwrap()
        .len(),
      2
    );
  }

  #[test]
  fn ensure_no_inline_assembly_detects_nested_control_flow() {
    let cases = [
      json!({
        "nodeType": "Block",
        "statements": [{
          "nodeType": "IfStatement",
          "trueBody": { "nodeType": "InlineAssembly" }
        }]
      }),
      json!({
        "nodeType": "Block",
        "statements": [{
          "nodeType": "DoWhileStatement",
          "body": { "nodeType": "InlineAssembly" }
        }]
      }),
      json!({
        "nodeType": "Block",
        "statements": [{
          "nodeType": "TryStatement",
          "clauses": [{
            "block": {
              "nodeType": "Block",
              "statements": [{ "nodeType": "InlineAssembly" }]
            }
          }]
        }]
      }),
    ];
    for case in cases {
      assert!(ensure_no_inline_assembly(&case).is_err());
    }
  }

  #[test]
  fn parse_selector_parses_canonical_signature() {
    let Some(solc) = find_default_solc() else {
      return;
    };
    let settings = AstOrchestrator::sanitize_settings(None).expect("default settings");

    let selector =
      parse_selector("tapStored(uint256 value)", &solc, &settings).expect("parse selector");

    match selector {
      FunctionSelectorKind::Canonical { name, signature } => {
        assert_eq!(name, "tapStored");
        assert!(
          signature.iter().any(|entry| entry.contains("uint256")),
          "signature should include uint256 type"
        );
      }
      other => panic!("expected canonical selector, found {:?}", other),
    }
  }
}

#[cfg(test)]
mod proptests {
  use super::*;
  use proptest::prelude::*;
  use serde_json::json;
  use std::collections::HashSet;

  fn stmt_without_asm() -> impl Strategy<Value = Value> {
    let leaf = prop_oneof![
      Just(json!({ "nodeType": "Return", "src": "0:6:0" })),
      any::<u16>().prop_map(|n| json!({
        "nodeType": "ExpressionStatement",
        "src": "0:4:0",
        "expression": { "nodeType": "Identifier", "name": format!("stmt_{n}") }
      })),
    ];

    leaf.prop_recursive(4, 48, 3, |inner| {
      prop_oneof![
        // Block
        prop::collection::vec(inner.clone(), 0..4).prop_map(|stmts| json!({
          "nodeType": "Block",
          "src": "0:1:0",
          "statements": stmts
        })),
        // UncheckedBlock
        prop::collection::vec(inner.clone(), 0..4).prop_map(|stmts| json!({
          "nodeType": "UncheckedBlock",
          "src": "0:1:0",
          "statements": stmts
        })),
        // IfStatement (single-statement or block trueBody, optional falseBody)
        (inner.clone(), proptest::option::of(inner.clone())).prop_map(|(t, f)| {
          match f {
            Some(false_body) => json!({
              "nodeType": "IfStatement",
              "src": "0:2:0",
              "trueBody": t,
              "falseBody": false_body
            }),
            None => json!({
              "nodeType": "IfStatement",
              "src": "0:2:0",
              "trueBody": t
            }),
          }
        }),
        // ForStatement
        inner.clone().prop_map(|body| json!({
          "nodeType": "ForStatement",
          "src": "0:3:0",
          "body": body
        })),
        // WhileStatement
        inner.clone().prop_map(|body| json!({
          "nodeType": "WhileStatement",
          "src": "0:4:0",
          "body": body
        })),
        // DoWhileStatement
        inner.clone().prop_map(|body| json!({
          "nodeType": "DoWhileStatement",
          "src": "0:5:0",
          "body": body
        })),
        // TryStatement with 1..=2 clauses
        prop::collection::vec(prop::collection::vec(inner, 0..3), 1..3).prop_map(|clauses| {
          let clause_nodes: Vec<Value> = clauses
            .into_iter()
            .map(|stmts| {
              json!({
                "nodeType": "TryCatchClause",
                "block": {
                  "nodeType": "Block",
                  "src": "0:6:0",
                  "statements": stmts
                }
              })
            })
            .collect();
          json!({
            "nodeType": "TryStatement",
            "src": "0:6:0",
            "clauses": clause_nodes
          })
        }),
      ]
    })
  }

  fn count_returns(stmts: &[Value]) -> usize {
    stmts.iter().map(count_returns_in_stmt).sum()
  }

  fn count_returns_in_stmt(stmt: &Value) -> usize {
    match node_type(stmt) {
      Some("Return") => 1,
      Some("Block") | Some("UncheckedBlock") => stmt
        .get("statements")
        .and_then(Value::as_array)
        .map(|arr| count_returns(arr))
        .unwrap_or(0),
      Some("IfStatement") => {
        let t = stmt.get("trueBody").map(count_returns_in_stmt).unwrap_or(0);
        let f = stmt
          .get("falseBody")
          .map(count_returns_in_stmt)
          .unwrap_or(0);
        t + f
      }
      Some("ForStatement") | Some("WhileStatement") | Some("DoWhileStatement") => {
        stmt.get("body").map(count_returns_in_stmt).unwrap_or(0)
      }
      Some("TryStatement") => stmt
        .get("clauses")
        .and_then(Value::as_array)
        .map(|clauses| {
          clauses
            .iter()
            .filter_map(|c| c.get("block"))
            .map(count_returns_in_stmt)
            .sum()
        })
        .unwrap_or(0),
      _ => 0,
    }
  }

  fn is_hook_stmt(stmt: &Value, expected_idx: usize) -> bool {
    stmt.get("nodeType").and_then(Value::as_str) == Some("ExpressionStatement")
      && stmt.get("hookIdx").and_then(Value::as_u64) == Some(expected_idx as u64)
  }

  fn assert_control_flow_invariants(
    stmts: &[Value],
    template_len: usize,
  ) -> std::result::Result<(), TestCaseError> {
    for (idx, stmt) in stmts.iter().enumerate() {
      match node_type(stmt) {
        Some("Return") => {
          prop_assert!(
            idx >= template_len,
            "Return at index {idx} was not preceded by {template_len} after-hook statements"
          );
          for k in 0..template_len {
            let hook_pos = idx - template_len + k;
            prop_assert!(
              is_hook_stmt(&stmts[hook_pos], k),
              "Expected hook[{k}] immediately before Return"
            );
          }
        }
        Some("Block") | Some("UncheckedBlock") => {
          let inner = stmt["statements"].as_array().expect("block statements");
          assert_control_flow_invariants(inner, template_len)?;
        }
        Some("IfStatement") => {
          let t = stmt.get("trueBody").expect("trueBody");
          prop_assert!(
            matches!(node_type(t), Some("Block") | Some("UncheckedBlock")),
            "IfStatement trueBody must be normalized to a Block/UncheckedBlock"
          );
          assert_control_flow_invariants(
            t["statements"].as_array().expect("true stmts"),
            template_len,
          )?;
          if let Some(f) = stmt.get("falseBody") {
            prop_assert!(
              matches!(node_type(f), Some("Block") | Some("UncheckedBlock")),
              "IfStatement falseBody must be normalized to a Block/UncheckedBlock"
            );
            assert_control_flow_invariants(
              f["statements"].as_array().expect("false stmts"),
              template_len,
            )?;
          }
        }
        Some("ForStatement") | Some("WhileStatement") | Some("DoWhileStatement") => {
          let body = stmt.get("body").expect("loop body");
          prop_assert!(
            matches!(node_type(body), Some("Block") | Some("UncheckedBlock")),
            "Loop body must be normalized to a Block/UncheckedBlock"
          );
          assert_control_flow_invariants(
            body["statements"].as_array().expect("loop stmts"),
            template_len,
          )?;
        }
        Some("TryStatement") => {
          for clause in stmt["clauses"].as_array().expect("try clauses") {
            let block_stmts = clause["block"]["statements"]
              .as_array()
              .expect("clause stmts");
            assert_control_flow_invariants(block_stmts, template_len)?;
          }
        }
        _ => {}
      }
    }
    Ok(())
  }

  fn collect_allocated_ids(value: &Value, ids: &mut Vec<i64>) {
    match value {
      Value::Object(map) => {
        if let Some(id) = map.get("id").and_then(Value::as_i64) {
          ids.push(id);
        }
        for child in map.values() {
          collect_allocated_ids(child, ids);
        }
      }
      Value::Array(items) => {
        for item in items {
          collect_allocated_ids(item, ids);
        }
      }
      _ => {}
    }
  }

  proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    #[test]
    fn inject_after_covers_every_return_wraps_control_flow_and_allocates_unique_ids(
      mut stmts in prop::collection::vec(stmt_without_asm(), 0..5),
      template_len in 1usize..4,
      initial_next_id in 0i64..500,
    ) {
      let returns_before = count_returns(&stmts);
      let template: Vec<Value> = (0..template_len)
        .map(|k| json!({
          "nodeType": "ExpressionStatement",
          "hookIdx": k,
          "expression": { "nodeType": "Identifier", "name": format!("afterHook_{k}") }
        }))
        .collect();

      let mut next_id = initial_next_id;
      inject_after(&mut stmts, &template, &mut next_id).expect("inject_after succeeds");

      // 1. Return count is strictly invariant.
      prop_assert_eq!(count_returns(&stmts), returns_before);
      // 2. Every return at any depth is immediately preceded by exact template clones,
      //    and all if/for/while/do-while branches are normalized to Blocks.
      assert_control_flow_invariants(&stmts, template_len)?;
      // 3. Every allocated ID is strictly > initial_next_id and pairwise unique.
      let mut allocated = Vec::new();
      collect_allocated_ids(&Value::Array(stmts), &mut allocated);
      let unique: HashSet<i64> = allocated.iter().copied().collect();
      prop_assert_eq!(allocated.len(), unique.len());
      for id in &allocated {
        prop_assert!(*id > initial_next_id);
        prop_assert!(*id <= next_id);
      }
      prop_assert_eq!(next_id, initial_next_id + allocated.len() as i64);
    }

    #[test]
    fn ensure_no_inline_assembly_accepts_all_clean_trees_and_rejects_injected_assembly(
      stmts in prop::collection::vec(stmt_without_asm(), 0..5),
      wrapper_kind in 0u8..7,
    ) {
      let clean_block = json!({
        "nodeType": "Block",
        "statements": stmts.clone()
      });
      prop_assert!(ensure_no_inline_assembly(&clean_block).is_ok());

      let asm = json!({ "nodeType": "InlineAssembly" });
      let wrapped_asm = match wrapper_kind {
        0 => asm,
        1 => json!({ "nodeType": "UncheckedBlock", "statements": [asm] }),
        2 => json!({ "nodeType": "IfStatement", "trueBody": asm }),
        3 => json!({ "nodeType": "IfStatement", "trueBody": { "nodeType": "Block", "statements": [] }, "falseBody": asm }),
        4 => json!({ "nodeType": "ForStatement", "body": asm }),
        5 => json!({ "nodeType": "WhileStatement", "body": asm }),
        _ => json!({ "nodeType": "DoWhileStatement", "body": asm }),
      };
      let mut dirty_stmts = stmts;
      dirty_stmts.push(wrapped_asm);
      let dirty_block = json!({
        "nodeType": "Block",
        "statements": dirty_stmts
      });
      prop_assert!(ensure_no_inline_assembly(&dirty_block).is_err());
    }

    #[test]
    fn ensure_block_is_idempotent_and_preserves_original_statement(
      stmt in stmt_without_asm(),
      initial_next_id in 0i64..1000,
    ) {
      let was_block = matches!(node_type(&stmt), Some("Block") | Some("UncheckedBlock"));
      let original = stmt.clone();
      let mut node = stmt;
      let mut next_id = initial_next_id;

      ensure_block(&mut node, &mut next_id).expect("first ensure_block");
      if was_block {
        prop_assert_eq!(node.clone(), original);
        prop_assert_eq!(next_id, initial_next_id);
      } else {
        prop_assert_eq!(node_type(&node), Some("Block"));
        prop_assert_eq!(next_id, initial_next_id + 1);
        let wrapped = node["statements"].as_array().expect("statements");
        prop_assert_eq!(wrapped.len(), 1);
        prop_assert_eq!(&wrapped[0], &original);
      }

      // Calling ensure_block a second time must be a strict no-op.
      let after_first = node.clone();
      let id_after_first = next_id;
      ensure_block(&mut node, &mut next_id).expect("second ensure_block");
      prop_assert_eq!(node, after_first);
      prop_assert_eq!(next_id, id_after_first);
    }
  }
}
