use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use foundry_compilers::artifacts::{
  CompilerOutput, SolcInput, SolcLanguage as FoundrySolcLanguage, Source, Sources,
};
use foundry_compilers::compilers::vyper::VyperInput;
use foundry_compilers::compilers::CompilerOutput as FoundryCompilerOutput;
use log::{error, info, warn};
use serde_json::{json, Value};

use super::input::CompilationInput;
use super::output::{build_compile_output, from_standard_json, vyper_error_to_core, CompileOutput};
use super::project_runner::ProjectRunner;
use crate::internal::config::{
  CompilerConfig, CompilerConfigOptions, CompilerLanguage, SolcConfig,
};
use crate::internal::errors::{map_err_with_context, Error, Result};
use crate::internal::project::{
  create_synthetic_context, FoundryAdapter, HardhatAdapter, ProjectContext,
};
use crate::internal::{solc, vyper};

const LOG_TARGET: &str = "tevm::compiler.core";

#[derive(Clone)]
pub struct State {
  pub config: CompilerConfig,
  pub project: Option<ProjectContext>,
}

#[derive(Clone)]
pub enum SourceTarget {
  Text(String),
  Ast(Value),
}

#[derive(Clone)]
pub enum SourceValue {
  Text(String),
  Ast(Value),
}

pub fn init(config: CompilerConfig, project: Option<ProjectContext>) -> Result<State> {
  let project = match project {
    Some(context) => {
      info!(
        target: LOG_TARGET,
        "using provided project context (layout={:?}, root={})",
        context.layout,
        context.root.display()
      );
      Some(context)
    }
    None => match ProjectRunner::prepare_synthetic_context(&config)? {
      Some(context) => {
        info!(
          target: LOG_TARGET,
          "prepared synthetic workspace at {}",
          context.root.display()
        );
        Some(context)
      }
      None => {
        if !config.cache_enabled {
          warn!(
            target: LOG_TARGET,
            "synthetic workspace disabled (cache_enabled=false); proceeding without caching sources"
          );
        } else {
          info!(
            target: LOG_TARGET,
            "no project context detected; compiling without synthetic workspace"
          );
        }
        None
      }
    },
  };
  if config.language.is_solc_language() {
    info!(
      target: LOG_TARGET,
      "ensuring solc {} is available",
      config.solc_version
    );
    solc::ensure_installed(&config.solc_version)?;
  } else if config.language == CompilerLanguage::Vyper {
    info!(target: LOG_TARGET, "using Vyper backend for compilation");
  }
  Ok(State { config, project })
}

pub fn init_with_context<F>(config: CompilerConfig, context_loader: F) -> Result<State>
where
  F: FnOnce() -> Result<(CompilerConfigOptions, ProjectContext)>,
{
  let (project_overrides, context) = context_loader()?;
  let resolved = config.merged(&project_overrides).map_err(Error::from)?;
  init(resolved, Some(context))
}

pub fn init_from_foundry_root(config: CompilerConfig, root: &Path) -> Result<State> {
  init_with_context(config, || FoundryAdapter::load(root))
}

pub fn init_from_hardhat_root(config: CompilerConfig, root: &Path) -> Result<State> {
  init_with_context(config, || HardhatAdapter::load(root))
}

pub fn init_from_root(config: CompilerConfig, root: &Path) -> Result<State> {
  let context = create_synthetic_context(root)?;
  init(config, Some(context))
}

pub fn resolve_config(
  state: &State,
  overrides: Option<&CompilerConfigOptions>,
) -> Result<CompilerConfig> {
  state.config.merge_options(overrides).map_err(Error::from)
}

pub fn compile_source(
  state: &State,
  config: &CompilerConfig,
  target: SourceTarget,
) -> Result<CompileOutput> {
  let input = match target {
    SourceTarget::Text(source) => CompilationInput::InlineSource { source },
    SourceTarget::Ast(unit) => {
      let mut units = BTreeMap::new();
      units.insert("__VIRTUAL__.sol".to_string(), unit);
      CompilationInput::AstUnits { units }
    }
  };
  compile_as(state, config, input)
}

pub fn compile_sources(
  state: &State,
  config: &CompilerConfig,
  sources: BTreeMap<String, SourceValue>,
) -> Result<CompileOutput> {
  let input = compilation_input_from_values(sources)?;
  compile_as(state, config, input)
}

pub fn compile_files(
  config: &CompilerConfig,
  paths: Vec<PathBuf>,
  language_override: Option<CompilerLanguage>,
) -> Result<CompileOutput> {
  compile_file_paths(config, paths, language_override)
}

pub fn compile_as(
  state: &State,
  config: &CompilerConfig,
  input: CompilationInput,
) -> Result<CompileOutput> {
  if let Some(context) = &state.project {
    info!(
      target: LOG_TARGET,
      "attempting to compile as project (layout={:?})",
      context.layout
    );
    let runner = ProjectRunner::new(context);
    match runner.compile(config, &input)? {
      Some(result) => {
        info!(target: LOG_TARGET, "compilation succeeded");
        return Ok(result);
      }
      None => {
        info!(
          target: LOG_TARGET,
          "unable to compile a project; falling back to standalone pipeline"
        );
      }
    }
  } else {
    info!(
      target: LOG_TARGET,
      "no project context attached; using standalone compiler pipeline"
    );
  }

  compile_pure(config, input)
}

pub fn compile_project(state: &State, config: &CompilerConfig) -> Result<CompileOutput> {
  let runner = project_runner(state)?;
  runner.compile_project(config)
}

pub fn compile_contract(
  state: &State,
  config: &CompilerConfig,
  contract_name: &str,
) -> Result<CompileOutput> {
  let runner = project_runner(state)?;
  runner.compile_contract(config, contract_name)
}

fn compile_pure(config: &CompilerConfig, input: CompilationInput) -> Result<CompileOutput> {
  match input {
    CompilationInput::InlineSource { source } => {
      info!(
        target: LOG_TARGET,
        "compiling inline source (len={}, language={:?})",
        source.len(),
        config.language
      );
      compile_inline_source(config, source, config.language)
    }
    CompilationInput::SourceMap {
      sources,
      language_override,
    } => {
      info!(
        target: LOG_TARGET,
        "compiling source map (entries={}, language_override={:?})",
        sources.len(),
        language_override
      );
      let resolved_language = language_override.unwrap_or(config.language);
      let solc_sources = sources_from_map(sources);
      compile_standard_sources(config, solc_sources, resolved_language)
    }
    CompilationInput::AstUnits { units } => {
      info!(
        target: LOG_TARGET,
        "compiling pre-parsed AST units (count={})",
        units.len()
      );
      compile_ast_sources(config, units)
    }
    CompilationInput::FilePaths {
      paths,
      language_override,
    } => {
      info!(
        target: LOG_TARGET,
        "compiling filesystem paths (count={}, language_override={:?})",
        paths.len(),
        language_override
      );
      compile_file_paths(config, paths, language_override)
    }
  }
}

fn compile_inline_source(
  config: &CompilerConfig,
  source: String,
  language: CompilerLanguage,
) -> Result<CompileOutput> {
  let mut sources = Sources::new();
  let virtual_name = match language {
    CompilerLanguage::Solidity => "__VIRTUAL__.sol",
    CompilerLanguage::Yul => "__VIRTUAL__.yul",
    CompilerLanguage::Vyper => "__VIRTUAL__.vy",
  };
  sources.insert(PathBuf::from(virtual_name), Source::new(source));
  compile_standard_sources(config, sources, language)
}

fn compile_standard_sources(
  config: &CompilerConfig,
  sources: Sources,
  language: CompilerLanguage,
) -> Result<CompileOutput> {
  match language {
    CompilerLanguage::Solidity | CompilerLanguage::Yul => {
      info!(
        target: LOG_TARGET,
        "running solc compilation (language={:?}, sources={})",
        language,
        sources.len()
      );
      let solc_language = to_solc_language(language)?;
      let solc_config = SolcConfig {
        version: config.solc_version.clone(),
        settings: config.solc_settings.clone(),
        language: solc_language,
      };
      let solc = solc::ensure_installed(&solc_config.version)?;
      let mut input = SolcInput::new(solc_language, sources, solc_config.settings.clone());
      input.sanitize(&solc.version);
      let output: CompilerOutput =
        map_err_with_context(solc.compile_as(&input), "Solc compilation failed")?;
      Ok(from_standard_json(output).with_solc_version(&solc.version))
    }
    CompilerLanguage::Vyper => {
      info!(
        target: LOG_TARGET,
        "running vyper compilation (sources={})",
        sources.len()
      );
      let vyper_compiler = vyper::ensure_installed(config.vyper_settings.path.clone())?;
      let search_paths = combined_vyper_search_paths(config);
      let mut settings = config
        .vyper_settings
        .to_vyper_settings(search_paths)
        .map_err(Error::from)?;
      settings.sanitize(&vyper_compiler.version);
      let mut input = VyperInput::new(sources, settings, &vyper_compiler.version);
      input.sanitize(&vyper_compiler.version);
      let output = map_err_with_context(
        vyper_compiler.compile_exact(&input),
        "Vyper compilation failed",
      )?;
      let compiler_output = FoundryCompilerOutput::from(output);
      let raw_artifacts = map_err_with_context(
        serde_json::to_value(&compiler_output),
        "Failed to serialise Vyper compiler output",
      )?;
      let errors = compiler_output
        .errors
        .iter()
        .map(vyper_error_to_core)
        .collect();
      Ok(build_compile_output(
        &compiler_output.contracts,
        &compiler_output.sources,
        raw_artifacts,
        errors,
      ))
    }
  }
}

fn compile_ast_sources(
  config: &CompilerConfig,
  ast_sources: BTreeMap<String, Value>,
) -> Result<CompileOutput> {
  if !matches!(config.language, CompilerLanguage::Solidity) {
    // TODO: support once merged https://github.com/foundry-rs/compilers/pull/291
    return Err(Error::new(
      "AST compilation is only supported for Solidity sources.",
    ));
  }
  let solc_config = SolcConfig {
    version: config.solc_version.clone(),
    settings: config.solc_settings.clone(),
    language: FoundrySolcLanguage::Solidity,
  };
  let solc = solc::ensure_installed(&solc_config.version)?;
  let settings_value = map_err_with_context(
    serde_json::to_value(&solc_config.settings),
    "Failed to serialize settings",
  )?;

  let mut sources_value = serde_json::Map::new();
  for (file_name, ast_value) in ast_sources {
    sources_value.insert(file_name, json!({ "ast": ast_value }));
  }

  let input = json!({
    "language": "SolidityAST",
    "sources": sources_value,
    "settings": settings_value
  });

  let output: CompilerOutput =
    map_err_with_context(solc.compile_as(&input), "Solc compilation failed")?;
  Ok(from_standard_json(output).with_solc_version(&solc.version))
}

fn compile_file_paths(
  config: &CompilerConfig,
  paths: Vec<PathBuf>,
  language_override: Option<CompilerLanguage>,
) -> Result<CompileOutput> {
  if paths.is_empty() {
    warn!(
      target: LOG_TARGET,
      "compile_file_paths invoked with empty input"
    );
    return Err(Error::new("compileFiles requires at least one path."));
  }

  let path_count = paths.len();
  info!(
    target: LOG_TARGET,
    "compiling filesystem sources (count={}, language_override={:?})",
    path_count,
    language_override
  );

  let mut string_entries: BTreeMap<String, String> = BTreeMap::new();
  let mut ast_entries: BTreeMap<String, Value> = BTreeMap::new();
  let mut detected_language: Option<CompilerLanguage> = None;

  for original in paths {
    let content = match fs::read_to_string(&original) {
      Ok(content) => content,
      Err(err) => {
        error!(
          target: LOG_TARGET,
          "failed to read source file {}: {}",
          original.display(),
          err
        );
        return Err(Error::with_context(
          format!("Failed to read source file {}", original.display()),
          err,
        ));
      }
    };
    let canonical_path = original.canonicalize().unwrap_or_else(|_| original.clone());
    let canonical_string = canonical_path.to_string_lossy().into_owned();

    if try_parse_ast_from_file(&canonical_string, &content, &mut ast_entries)? {
      continue;
    }

    let inferred = infer_compiler_language(&canonical_path, &content, language_override)?;
    if language_override.is_none() {
      if let Some(existing) = detected_language {
        if existing != inferred {
          warn!(
            target: LOG_TARGET,
            "detected mixed source languages ({existing:?} vs {inferred:?})"
          );
          return Err(Error::new(
            "compileFiles requires all non-AST sources to share the same language. Provide language explicitly to disambiguate.",
          ));
        }
      } else {
        detected_language = Some(inferred);
      }
    }

    string_entries.insert(canonical_string, content);
  }

  if !string_entries.is_empty() && !ast_entries.is_empty() {
    warn!(
      target: LOG_TARGET,
      "rejecting mixed inline sources and AST entries"
    );
    return Err(Error::new(
      "compileSources does not support mixing inline source strings with AST entries in the same call.",
    ));
  }

  if !ast_entries.is_empty() {
    info!(
      target: LOG_TARGET,
      "delegating filesystem AST compilation (count={})",
      ast_entries.len()
    );
    let mut updated = config.clone();
    updated.language = CompilerLanguage::Solidity;
    return compile_ast_sources(&updated, ast_entries);
  }

  let final_language = language_override
    .or(detected_language)
    .unwrap_or(config.language);
  info!(
    target: LOG_TARGET,
    "using final language {:?} for filesystem compilation",
    final_language
  );
  let mut updated = config.clone();
  updated.language = final_language;
  let sources = sources_from_map(string_entries);
  compile_standard_sources(&updated, sources, final_language)
}

fn try_parse_ast_from_file(
  canonical_path: &str,
  content: &str,
  ast_entries: &mut BTreeMap<String, Value>,
) -> Result<bool> {
  let extension = Path::new(canonical_path)
    .extension()
    .and_then(|ext| ext.to_str())
    .map(|ext| ext.to_ascii_lowercase());
  let trimmed = content.trim_start();
  let maybe_json = trimmed.starts_with('{');

  if matches!(extension.as_deref(), Some("json")) {
    if !maybe_json {
      return Err(Error::new(
        "JSON sources must contain a Solidity AST object.",
      ));
    }
    let value: Value =
      map_err_with_context(serde_json::from_str(content), "Failed to parse JSON input")?;
    if !value.is_object() {
      return Err(Error::new(
        "JSON sources must contain a Solidity AST object.",
      ));
    }
    ast_entries.insert(canonical_path.to_string(), value);
    return Ok(true);
  }

  if maybe_json {
    let value: Value =
      map_err_with_context(serde_json::from_str(content), "Failed to parse JSON input")?;
    if value.is_object() {
      ast_entries.insert(canonical_path.to_string(), value);
      return Ok(true);
    }
  }

  Ok(false)
}

fn infer_compiler_language(
  path: &Path,
  _content: &str,
  override_language: Option<CompilerLanguage>,
) -> Result<CompilerLanguage> {
  if let Some(language) = override_language {
    return Ok(language);
  }

  let extension = path.extension().and_then(|ext| ext.to_str());
  match extension.map(|ext| ext.to_ascii_lowercase()) {
    Some(ext) if ext == "yul" => Ok(CompilerLanguage::Yul),
    Some(ext) if ext == "vy" || ext == "vyi" => Ok(CompilerLanguage::Vyper),
    Some(ext) if ext == "sol" || ext.is_empty() => Ok(CompilerLanguage::Solidity),
    Some(_) => Err(Error::new(format!(
      "Unable to infer compiler language for \"{}\". Provide language explicitly.",
      path.display()
    ))),
    None => Ok(CompilerLanguage::Solidity),
  }
}

fn compilation_input_from_values(
  sources: BTreeMap<String, SourceValue>,
) -> Result<CompilationInput> {
  let mut string_entries: BTreeMap<String, String> = BTreeMap::new();
  let mut ast_entries: BTreeMap<String, Value> = BTreeMap::new();

  for (path, value) in sources {
    match value {
      SourceValue::Text(source) => {
        string_entries.insert(path, source);
      }
      SourceValue::Ast(unit) => {
        ast_entries.insert(path, unit);
      }
    }
  }

  if !string_entries.is_empty() && !ast_entries.is_empty() {
    return Err(Error::new(
      "compileSources does not support mixing inline source strings with AST entries in the same call.",
    ));
  }

  if !ast_entries.is_empty() {
    return Ok(CompilationInput::AstUnits { units: ast_entries });
  }

  let mut inferred_language: Option<CompilerLanguage> = None;
  for path in string_entries.keys() {
    let path_buf = Path::new(path);
    let candidate = infer_compiler_language(path_buf, "", None)?;
    if let Some(existing) = inferred_language {
      if existing != candidate {
        return Err(Error::new(
          "compileSources requires all entries to share the same language. Provide language explicitly to disambiguate.",
        ));
      }
    } else {
      inferred_language = Some(candidate);
    }
  }

  Ok(CompilationInput::SourceMap {
    sources: string_entries,
    language_override: inferred_language,
  })
}

fn sources_from_map(entries: BTreeMap<String, String>) -> Sources {
  let mut sources = Sources::new();
  for (path, source) in entries {
    sources.insert(PathBuf::from(path), Source::new(source));
  }
  sources
}

fn project_runner(state: &State) -> Result<ProjectRunner<'_>> {
  let context = state
    .project
    .as_ref()
    .ok_or_else(|| Error::new("This compiler instance is not bound to a project root."))?;
  Ok(ProjectRunner::new(context))
}

fn to_solc_language(language: CompilerLanguage) -> Result<FoundrySolcLanguage> {
  match language {
    CompilerLanguage::Solidity => Ok(FoundrySolcLanguage::Solidity),
    CompilerLanguage::Yul => Ok(FoundrySolcLanguage::Yul),
    CompilerLanguage::Vyper => Err(Error::new(
      "Vyper sources must be compiled with the Vyper compiler.",
    )),
  }
}

fn combined_vyper_search_paths(config: &CompilerConfig) -> Option<Vec<PathBuf>> {
  let mut paths = BTreeSet::new();
  if let Some(custom) = &config.vyper_settings.search_paths {
    for path in custom {
      paths.insert(path.clone());
    }
  }
  for library in &config.library_paths {
    paths.insert(library.clone());
  }
  if paths.is_empty() {
    None
  } else {
    Some(paths.into_iter().collect())
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::collections::BTreeMap;
  use std::path::PathBuf;

  #[test]
  fn infer_compiler_language_handles_vyper_extensions() {
    let path = Path::new("contracts/Counter.vy");
    let language = infer_compiler_language(path, "", None).expect("language");
    assert_eq!(language, CompilerLanguage::Vyper);
  }

  #[test]
  fn try_parse_ast_from_file_accepts_json_ast_objects() {
    let mut entries = BTreeMap::new();
    let content = r#"{"nodeType":"SourceUnit","nodes": []}"#;
    let parsed =
      try_parse_ast_from_file("InlineExample.ast.json", content, &mut entries).expect("parse");
    assert!(parsed);
    assert_eq!(entries.len(), 1);
    assert_eq!(
      entries
        .values()
        .next()
        .and_then(|value| value.get("nodeType"))
        .and_then(|node_type| node_type.as_str()),
      Some("SourceUnit")
    );
  }

  #[test]
  fn try_parse_ast_from_file_skips_non_ast_json() {
    let mut entries = BTreeMap::new();
    let content = r#"[{"nodeType":"SourceUnit"}]"#;
    let parsed =
      try_parse_ast_from_file("InlineExample.ast", content, &mut entries).expect("parse");
    assert!(!parsed);
    assert!(entries.is_empty());
  }

  #[test]
  fn compilation_input_from_values_rejects_mixed_languages() {
    let mut sources = BTreeMap::new();
    sources.insert(
      "A.sol".to_string(),
      SourceValue::Text("contract A {}".into()),
    );
    sources.insert(
      "B.vy".to_string(),
      SourceValue::Text("@external\ndef foo():\n  pass".into()),
    );

    let error = compilation_input_from_values(sources).unwrap_err();
    assert!(error
      .to_string()
      .contains("compileSources requires all entries to share the same language"));
  }

  #[test]
  fn compilation_input_from_values_rejects_mixed_ast_and_sources() {
    let mut sources = BTreeMap::new();
    sources.insert(
      "InlineExample.sol".to_string(),
      SourceValue::Text("contract InlineExample { function foo() public {} }".into()),
    );
    sources.insert(
      "InlineExample.ast".to_string(),
      SourceValue::Ast(json!({"nodeType":"SourceUnit","nodes":[]})),
    );

    let error = compilation_input_from_values(sources).unwrap_err();
    assert!(error
      .to_string()
      .contains("compileSources does not support mixing inline source strings with AST entries"));
  }

  #[test]
  fn compile_vyper_source() {
    let mut config = CompilerConfig::default();
    config.language = CompilerLanguage::Vyper;

    let state = init(config.clone(), None).expect("state");

    let mut sources = BTreeMap::new();
    sources.insert(
      "Counter.vy".to_string(),
      SourceValue::Text(
        "@external\ndef increment(value: uint256) -> uint256:\n  return value + 1".to_string(),
      ),
    );

    let result = compile_sources(&state, &state.config, sources).expect("compile");
    assert!(result.raw_artifacts.is_object());
  }

  #[test]
  fn compile_vyper_source_errors_with_missing_binary() {
    let mut config = CompilerConfig::default();
    config.language = CompilerLanguage::Vyper;
    config.vyper_settings.path = Some(PathBuf::from("/definitely/missing/vyper"));

    let state = init(config.clone(), None).expect("state");

    let mut sources = BTreeMap::new();
    sources.insert(
      "Counter.vy".to_string(),
      SourceValue::Text("@external\ndef foo():\n  pass".to_string()),
    );

    let err = compile_sources(&state, &state.config, sources).unwrap_err();
    assert!(
      err
        .to_string()
        .contains("Failed to initialise Vyper compiler"),
      "unexpected error: {err}"
    );
  }
}
