//! Lowering `tree-sitter-tlaplus` CST into our clean TLA+ AST, plus local module resolution.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

use tree_sitter::{Node, Parser};

use crate::ast::*;

/// Standard TLA+ library modules recognized as built-in (not loaded from disk).
pub const STDLIB_MODULES: &[&str] = &[
    "Naturals",
    "Integers",
    "Reals",
    "Sequences",
    "FiniteSets",
    "Bags",
    "TLC",
    "TLAPS",
    "Randomization",
    "Json",
    "IOUtils",
    "CSV",
    "SequencesExt",
    "FiniteSetsExt",
    "Functions",
    "Folds",
    "Relation",
    "Graphs",
    "Bitwise",
    "Apalache",
];

pub fn is_stdlib_module(name: &str) -> bool {
    STDLIB_MODULES.contains(&name)
}

pub fn parse_tla(source: &str) -> Result<TlaModule, String> {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_tlaplus::LANGUAGE.into())
        .map_err(|e| format!("failed to load tree-sitter-tlaplus: {e}"))?;
    let tree = parser.parse(source, None).ok_or_else(|| "tree-sitter parse failed".to_string())?;
    let root = tree.root_node();

    let mut cursor = root.walk();
    for child in root.named_children(&mut cursor) {
        if child.kind() == "module" {
            return Ok(lower_module(child, source));
        }
    }
    Err("no TLA+ module found in source".to_string())
}

/// Load a `.tla` file and recursively load any non-stdlib `EXTENDS` modules from the same
/// directory (in topological dependency order, base modules first, entry module last).
pub fn load_module_graph(entry_path: &Path) -> Result<Vec<TlaModule>, String> {
    let dir = entry_path.parent().unwrap_or_else(|| Path::new("."));
    let mut visited = HashSet::new();
    let mut ordered = Vec::new();
    load_rec(entry_path, dir, &mut visited, &mut ordered)?;
    Ok(ordered)
}

fn load_rec(
    path: &Path,
    dir: &Path,
    visited: &mut HashSet<String>,
    ordered: &mut Vec<TlaModule>,
) -> Result<(), String> {
    let src =
        std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let module = parse_tla(&src)?;
    if !visited.insert(module.name.clone()) {
        return Ok(());
    }
    for ext in &module.extends {
        if is_stdlib_module(ext) || visited.contains(ext) {
            continue;
        }
        let sibling = dir.join(format!("{ext}.tla"));
        if sibling.exists() {
            load_rec(&sibling, dir, visited, ordered)?;
        }
    }
    // Also follow unaliased `INSTANCE Mod` (commonly used by `MC*.tla` wrappers like `MCChangRoberts`).
    for inst in &module.instances {
        if inst.alias.is_none()
            && inst.substitutions.is_empty()
            && !is_stdlib_module(&inst.module)
            && !visited.contains(&inst.module)
        {
            let sibling = dir.join(format!("{}.tla", inst.module));
            if sibling.exists() {
                load_rec(&sibling, dir, visited, ordered)?;
            }
        }
    }
    ordered.push(module);
    Ok(())
}

/// Merge a dependency-ordered list of modules (e.g., `[Paxos, MCPaxos]`) into a single effective
/// module view, keeping track of which definitions came from an `MC*` wrapper vs the base spec.
pub fn merge_extended_modules(modules: Vec<TlaModule>) -> TlaModule {
    let mut iter = modules.into_iter();
    let Some(mut merged) = iter.next() else {
        return TlaModule {
            name: "Spec".into(),
            extends: vec![],
            constants: vec![],
            variables: vec![],
            assumes: vec![],
            defs: vec![],
            instances: vec![],
            span: Span::default(),
        };
    };

    let mut seen_consts: HashSet<String> = merged.constants.iter().map(|c| c.name.clone()).collect();
    let mut seen_vars: HashSet<String> = merged.variables.iter().cloned().collect();
    let mut def_index: BTreeMap<String, usize> = merged
        .defs
        .iter()
        .enumerate()
        .map(|(i, d)| (d.name.clone(), i))
        .collect();

    for m in iter {
        // Keep the base module name if the outer module is an MC* wrapper, otherwise update.
        if !m.name.starts_with("MC") && !m.name.ends_with("_MC") && !m.name.ends_with("_TLC") {
            merged.name = m.name.clone();
        }
        for e in m.extends {
            if !merged.extends.contains(&e) {
                merged.extends.push(e);
            }
        }
        for c in m.constants {
            if seen_consts.insert(c.name.clone()) {
                merged.constants.push(c);
            }
        }
        for v in m.variables {
            if seen_vars.insert(v.clone()) {
                merged.variables.push(v);
            }
        }
        merged.assumes.extend(m.assumes);
        merged.instances.extend(m.instances);
        for d in m.defs {
            if let Some(&idx) = def_index.get(&d.name) {
                merged.defs[idx] = d;
            } else {
                def_index.insert(d.name.clone(), merged.defs.len());
                merged.defs.push(d);
            }
        }
    }
    merged
}

/// Expand aliased `INSTANCE` declarations (e.g., `V == INSTANCE Voting`,
/// `InChan == INSTANCE Channel WITH Data <- Message, chan <- in`) by loading the target module
/// from `dir` (or sibling subdirectories under `dir.parent()`), substituting `WITH` bindings,
/// prefixing its definitions as `{Alias}_{Op}`, and rewriting `Alias!Op` references.
pub fn expand_aliased_instances(merged: &mut TlaModule, dir: &Path) {
    let instances = merged.instances.clone();
    let parent_consts: HashSet<String> = merged.constants.iter().map(|c| c.name.clone()).collect();
    let parent_vars: HashSet<String> = merged.variables.iter().cloned().collect();
    let parent_defs: HashSet<String> = merged.defs.iter().map(|d| d.name.clone()).collect();

    let mut alias_renames: HashMap<(String, String), String> = HashMap::new();
    let mut added_defs: Vec<OpDef> = Vec::new();

    for inst in &instances {
        let Some(alias) = &inst.alias else {
            continue;
        };
        if !inst.params.is_empty() || is_stdlib_module(&inst.module) {
            continue;
        }
        let Some(sub_path) = find_module_file(&inst.module, dir) else {
            continue;
        };
        let Ok(sub_graph) = load_module_graph(&sub_path) else {
            continue;
        };
        let sub = merge_extended_modules(sub_graph);

        let mut sub_map: HashMap<String, Expr> = HashMap::new();
        for (lhs, rhs) in &inst.substitutions {
            sub_map.insert(lhs.clone(), rhs.clone());
        }

        // Map internal operator definitions of the instanced module to `{alias}_{name}`,
        // unless explicitly substituted or overridden by a same-named constant/var/type in parent
        // (e.g. `Ballot` in `Paxos` overriding `Voting.Ballot`).
        let mut to_emit = Vec::new();
        for d in &sub.defs {
            if d.name == "Spec" || d.name.ends_with("Spec") || d.name == "vars" {
                continue;
            }
            if sub_map.contains_key(&d.name) {
                continue;
            }
            // If parent defines a same-named type set (like `Ballot`) and the instanced module
            // defines it as `Nat`, let parent's definition win!
            if d.params.is_empty()
                && matches!(d.body.kind, ExprKind::NatSet | ExprKind::IntSet)
                && (parent_defs.contains(&d.name) || parent_consts.contains(&d.name))
            {
                continue;
            }
            if parent_vars.contains(&d.name) {
                continue;
            }
            let prefixed = format!("{alias}_{}", d.name);
            sub_map.insert(
                d.name.clone(),
                Expr::new(ExprKind::Ident(prefixed.clone()), d.span),
            );
            alias_renames.insert((alias.clone(), d.name.clone()), prefixed.clone());
            to_emit.push((prefixed, d.clone()));
        }

        for (prefixed, mut d) in to_emit {
            let mut local_map = sub_map.clone();
            for p in &d.params {
                local_map.remove(&p.name);
            }
            d.name = prefixed;
            d.body = crate::action::subst_expr(&d.body, &local_map);
            added_defs.push(d);
        }
    }

    if alias_renames.is_empty() {
        return;
    }

    // Rewrite `Alias!Op` and `Alias!Op(args)` in existing defs (leaving `Alias!Spec` intact).
    for d in &mut merged.defs {
        d.body = rewrite_alias_refs(&d.body, &alias_renames);
    }
    for a in &mut merged.assumes {
        a.expr = rewrite_alias_refs(&a.expr, &alias_renames);
    }
    // Prepend instanced defs so type inference sees them before dependent defs.
    let mut existing = std::mem::take(&mut merged.defs);
    added_defs.append(&mut existing);
    merged.defs = added_defs;
}

fn find_module_file(mod_name: &str, dir: &Path) -> Option<PathBuf> {
    let direct = dir.join(format!("{mod_name}.tla"));
    if direct.exists() {
        return Some(direct);
    }
    if let Some(parent) = dir.parent() {
        let up = parent.join(format!("{mod_name}.tla"));
        if up.exists() {
            return Some(up);
        }
        if let Ok(entries) = std::fs::read_dir(parent) {
            for e in entries.flatten() {
                let p = e.path().join(format!("{mod_name}.tla"));
                if p.exists() {
                    return Some(p);
                }
            }
        }
    }
    None
}

fn rewrite_alias_refs(expr: &Expr, renames: &HashMap<(String, String), String>) -> Expr {
    let sp = expr.span;
    let kind = match &expr.kind {
        ExprKind::ModuleRef { prefix, op } if prefix.len() == 1 => {
            let alias = &prefix[0];
            match &op.kind {
                ExprKind::Ident(name) => {
                    if let Some(prefixed) = renames.get(&(alias.clone(), name.clone())) {
                        return Expr::new(ExprKind::Ident(prefixed.clone()), sp);
                    }
                }
                ExprKind::Apply { callee, args } => {
                    if let ExprKind::Ident(name) = &callee.kind
                        && let Some(prefixed) = renames.get(&(alias.clone(), name.clone()))
                    {
                        let new_args = args
                            .iter()
                            .map(|a| rewrite_alias_refs(a, renames))
                            .collect();
                        return Expr::new(
                            ExprKind::Apply {
                                callee: Box::new(Expr::new(
                                    ExprKind::Ident(prefixed.clone()),
                                    callee.span,
                                )),
                                args: new_args,
                            },
                            sp,
                        );
                    }
                }
                _ => {}
            }
            ExprKind::ModuleRef {
                prefix: prefix.clone(),
                op: Box::new(rewrite_alias_refs(op, renames)),
            }
        }
        ExprKind::Prefix(op, e) => ExprKind::Prefix(*op, Box::new(rewrite_alias_refs(e, renames))),
        ExprKind::Postfix(op, e) => {
            ExprKind::Postfix(*op, Box::new(rewrite_alias_refs(e, renames)))
        }
        ExprKind::Infix(op, a, b) => ExprKind::Infix(
            op.clone(),
            Box::new(rewrite_alias_refs(a, renames)),
            Box::new(rewrite_alias_refs(b, renames)),
        ),
        ExprKind::ConjList(xs) => {
            ExprKind::ConjList(xs.iter().map(|x| rewrite_alias_refs(x, renames)).collect())
        }
        ExprKind::DisjList(xs) => {
            ExprKind::DisjList(xs.iter().map(|x| rewrite_alias_refs(x, renames)).collect())
        }
        ExprKind::Apply { callee, args } => ExprKind::Apply {
            callee: Box::new(rewrite_alias_refs(callee, renames)),
            args: args
                .iter()
                .map(|a| rewrite_alias_refs(a, renames))
                .collect(),
        },
        ExprKind::Quant { kind, bounds, body } => ExprKind::Quant {
            kind: *kind,
            bounds: bounds
                .iter()
                .map(|b| QuantBound {
                    pats: b.pats.clone(),
                    domain: rewrite_alias_refs(&b.domain, renames),
                })
                .collect(),
            body: Box::new(rewrite_alias_refs(body, renames)),
        },
        ExprKind::If {
            cond,
            then_br,
            else_br,
        } => ExprKind::If {
            cond: Box::new(rewrite_alias_refs(cond, renames)),
            then_br: Box::new(rewrite_alias_refs(then_br, renames)),
            else_br: Box::new(rewrite_alias_refs(else_br, renames)),
        },
        ExprKind::Case { arms, other } => ExprKind::Case {
            arms: arms
                .iter()
                .map(|(g, v)| (rewrite_alias_refs(g, renames), rewrite_alias_refs(v, renames)))
                .collect(),
            other: other
                .as_deref()
                .map(|o| Box::new(rewrite_alias_refs(o, renames))),
        },
        ExprKind::Let { defs, body } => ExprKind::Let {
            defs: defs
                .iter()
                .map(|d| {
                    let mut nd = d.clone();
                    nd.body = rewrite_alias_refs(&d.body, renames);
                    nd
                })
                .collect(),
            body: Box::new(rewrite_alias_refs(body, renames)),
        },
        ExprKind::SetLit(xs) => {
            ExprKind::SetLit(xs.iter().map(|x| rewrite_alias_refs(x, renames)).collect())
        }
        ExprKind::TupleLit(xs) => {
            ExprKind::TupleLit(xs.iter().map(|x| rewrite_alias_refs(x, renames)).collect())
        }
        ExprKind::SetFilter { bound, filter } => ExprKind::SetFilter {
            bound: Box::new(QuantBound {
                pats: bound.pats.clone(),
                domain: rewrite_alias_refs(&bound.domain, renames),
            }),
            filter: Box::new(rewrite_alias_refs(filter, renames)),
        },
        ExprKind::SetMap { expr: e, bounds } => ExprKind::SetMap {
            expr: Box::new(rewrite_alias_refs(e, renames)),
            bounds: bounds
                .iter()
                .map(|b| QuantBound {
                    pats: b.pats.clone(),
                    domain: rewrite_alias_refs(&b.domain, renames),
                })
                .collect(),
        },
        ExprKind::FuncLit { bounds, body } => ExprKind::FuncLit {
            bounds: bounds
                .iter()
                .map(|b| QuantBound {
                    pats: b.pats.clone(),
                    domain: rewrite_alias_refs(&b.domain, renames),
                })
                .collect(),
            body: Box::new(rewrite_alias_refs(body, renames)),
        },
        ExprKind::FuncApply { base, args } => ExprKind::FuncApply {
            base: Box::new(rewrite_alias_refs(base, renames)),
            args: args
                .iter()
                .map(|a| rewrite_alias_refs(a, renames))
                .collect(),
        },
        ExprKind::RecordLit(fs) => ExprKind::RecordLit(
            fs.iter()
                .map(|(k, v)| (k.clone(), rewrite_alias_refs(v, renames)))
                .collect(),
        ),
        ExprKind::FieldAccess(b, f) => {
            ExprKind::FieldAccess(Box::new(rewrite_alias_refs(b, renames)), f.clone())
        }
        ExprKind::Except { base, updates } => ExprKind::Except {
            base: Box::new(rewrite_alias_refs(base, renames)),
            updates: updates
                .iter()
                .map(|u| ExceptUpdate {
                    path: u
                        .path
                        .iter()
                        .map(|s| match s {
                            ExceptStep::Index(args) => ExceptStep::Index(
                                args.iter().map(|a| rewrite_alias_refs(a, renames)).collect(),
                            ),
                            ExceptStep::Field(f) => ExceptStep::Field(f.clone()),
                        })
                        .collect(),
                    value: rewrite_alias_refs(&u.value, renames),
                })
                .collect(),
        },
        other => other.clone(),
    };
    Expr::new(kind, sp)
}

fn sanitize_custom_op_name(raw: &str) -> String {
    if raw
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return raw.to_string();
    }
    let stripped = raw.trim_start_matches('\\');
    if !stripped.is_empty() && stripped.chars().all(|c| c.is_ascii_alphanumeric()) {
        return format!("op_{stripped}");
    }
    match raw {
        "<<" => "op_ll".into(),
        ">>" => "op_gg".into(),
        "++" => "op_plusplus".into(),
        "--" => "op_minusminus".into(),
        "**" => "op_starstar".into(),
        "//" => "op_slashslash".into(),
        "%%" => "op_modmod".into(),
        "^^" => "op_powpow".into(),
        "&&" => "op_ampamp".into(),
        "||" => "op_barbar".into(),
        "$$" => "op_doldol".into(),
        "##" => "op_hashhash".into(),
        "??" => "op_qq".into(),
        "!!" => "op_bangbang".into(),
        _ => "op_custom".into(),
    }
}

fn span_of(node: Node<'_>) -> Span {
    let pos = node.start_position();
    Span {
        line: pos.row + 1,
        col: pos.column + 1,
        start: node.start_byte(),
        end: node.end_byte(),
    }
}

fn text_of<'a>(node: Node<'a>, src: &'a str) -> &'a str {
    &src[node.start_byte()..node.end_byte()]
}

fn is_comment_or_line(kind: &str) -> bool {
    matches!(
        kind,
        "comment" | "block_comment" | "single_line" | "double_line" | "header_line" | "pcal_algorithm"
    )
}

fn lower_module(node: Node<'_>, src: &str) -> TlaModule {
    let name = node
        .child_by_field_name("name")
        .map(|n| text_of(n, src).to_string())
        .unwrap_or_else(|| "Module".to_string());

    let mut extends = Vec::new();
    let mut constants = Vec::new();
    let mut variables = Vec::new();
    let mut assumes = Vec::new();
    let mut defs = Vec::new();
    let mut instances = Vec::new();
    let mut recursive_names: HashSet<String> = HashSet::new();

    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        if is_comment_or_line(child.kind()) {
            continue;
        }
        match child.kind() {
            "extends" => {
                let mut c = child.walk();
                for ch in child.named_children(&mut c) {
                    if ch.kind() == "identifier_ref" {
                        extends.push(text_of(ch, src).to_string());
                    }
                }
            }
            "constant_declaration" => {
                let mut c = child.walk();
                for ch in child.named_children(&mut c) {
                    match ch.kind() {
                        "identifier" => constants.push(ConstDecl {
                            name: text_of(ch, src).to_string(),
                            arity: 0,
                            span: span_of(ch),
                        }),
                        "operator_declaration" => {
                            if let Some(n) = ch.child_by_field_name("name") {
                                let arity = count_op_decl_params(ch);
                                constants.push(ConstDecl {
                                    name: text_of(n, src).to_string(),
                                    arity,
                                    span: span_of(ch),
                                });
                            }
                        }
                        _ => {}
                    }
                }
            }
            "variable_declaration" => {
                let mut c = child.walk();
                for ch in child.named_children(&mut c) {
                    if ch.kind() == "identifier" {
                        variables.push(text_of(ch, src).to_string());
                    }
                }
            }
            "assumption" => {
                let aname = child
                    .child_by_field_name("name")
                    .map(|n| text_of(n, src).to_string());
                if let Some(expr_node) = find_last_expr_child(child) {
                    assumes.push(AssumeDecl {
                        name: aname,
                        expr: lower_expr(expr_node, src),
                        span: span_of(child),
                    });
                }
            }
            "recursive_declaration" => {
                let mut c = child.walk();
                for ch in child.named_children(&mut c) {
                    if ch.kind() == "operator_declaration"
                        && let Some(n) = ch.child_by_field_name("name")
                    {
                        recursive_names.insert(text_of(n, src).to_string());
                    }
                }
            }
            "operator_definition" => {
                let mut def = lower_op_def(child, src, false);
                if recursive_names.contains(&def.name) {
                    def.is_recursive = true;
                }
                defs.push(def);
            }
            "function_definition" => {
                let mut def = lower_func_def(child, src, false);
                if recursive_names.contains(&def.name) {
                    def.is_recursive = true;
                }
                defs.push(def);
            }
            "module_definition" => {
                if let Some(inst) = lower_module_def(child, src, false) {
                    instances.push(inst);
                }
            }
            "instance" => {
                instances.push(lower_instance(child, None, vec![], false, src));
            }
            "local_definition" => {
                let mut c = child.walk();
                for ch in child.named_children(&mut c) {
                    match ch.kind() {
                        "operator_definition" => {
                            let mut def = lower_op_def(ch, src, true);
                            if recursive_names.contains(&def.name) {
                                def.is_recursive = true;
                            }
                            defs.push(def);
                        }
                        "function_definition" => {
                            let mut def = lower_func_def(ch, src, true);
                            if recursive_names.contains(&def.name) {
                                def.is_recursive = true;
                            }
                            defs.push(def);
                        }
                        "module_definition" => {
                            if let Some(inst) = lower_module_def(ch, src, true) {
                                instances.push(inst);
                            }
                        }
                        "instance" => {
                            instances.push(lower_instance(ch, None, vec![], true, src));
                        }
                        _ => {}
                    }
                }
            }
            // Theorems, lemmas, proofs, nested modules — skip for model migration.
            "theorem" | "use_or_hide" | "module" => {}
            _ => {}
        }
    }

    TlaModule {
        name,
        extends,
        constants,
        variables,
        assumes,
        defs,
        instances,
        span: span_of(node),
    }
}

fn count_op_decl_params(node: Node<'_>) -> usize {
    let mut count = 0;
    let mut c = node.walk();
    for ch in node.children_by_field_name("parameter", &mut c) {
        if ch.is_named() {
            count += 1;
        }
    }
    count
}

fn lower_op_params(node: Node<'_>, src: &str) -> Vec<OpParam> {
    let mut params = Vec::new();
    let mut c = node.walk();
    for ch in node.children_by_field_name("parameter", &mut c) {
        match ch.kind() {
            "identifier" => params.push(OpParam {
                name: text_of(ch, src).to_string(),
                arity: 0,
            }),
            "operator_declaration" => {
                if let Some(n) = ch.child_by_field_name("name") {
                    params.push(OpParam {
                        name: text_of(n, src).to_string(),
                        arity: count_op_decl_params(ch),
                    });
                }
            }
            _ => {}
        }
    }
    params
}

fn lower_op_def(node: Node<'_>, src: &str, is_local: bool) -> OpDef {
    let raw_name = node
        .child_by_field_name("name")
        .map(|n| text_of(n, src).to_string())
        .unwrap_or_default();
    let name = sanitize_custom_op_name(&raw_name);
    let params = lower_op_params(node, src);
    let body = node
        .child_by_field_name("definition")
        .map(|n| lower_expr(n, src))
        .unwrap_or_else(|| Expr::new(ExprKind::Unsupported("empty def".into()), span_of(node)));
    OpDef {
        name,
        params,
        body,
        is_local,
        is_recursive: false,
        span: span_of(node),
    }
}

/// `f[x \in S] == body` is equivalent to `f == [x \in S |-> body]`.
fn lower_func_def(node: Node<'_>, src: &str, is_local: bool) -> OpDef {
    let name = node
        .child_by_field_name("name")
        .map(|n| text_of(n, src).to_string())
        .unwrap_or_default();
    let mut bounds = Vec::new();
    let mut c = node.walk();
    for ch in node.named_children(&mut c) {
        if ch.kind() == "quantifier_bound" {
            bounds.push(lower_quant_bound(ch, src));
        }
    }
    let body_expr = node
        .child_by_field_name("definition")
        .map(|n| lower_expr(n, src))
        .unwrap_or_else(|| Expr::new(ExprKind::Unsupported("empty func def".into()), span_of(node)));
    let body = Expr::new(
        ExprKind::FuncLit {
            bounds,
            body: Box::new(body_expr),
        },
        span_of(node),
    );
    OpDef {
        name,
        params: vec![],
        body,
        is_local,
        is_recursive: false,
        span: span_of(node),
    }
}

fn lower_module_def(node: Node<'_>, src: &str, is_local: bool) -> Option<InstanceDef> {
    let alias = node.child_by_field_name("name").map(|n| text_of(n, src).to_string());
    let params = lower_op_params(node, src);
    let def = node.child_by_field_name("definition")?;
    Some(lower_instance(def, alias, params, is_local, src))
}

fn lower_instance(
    node: Node<'_>,
    alias: Option<String>,
    params: Vec<OpParam>,
    is_local: bool,
    src: &str,
) -> InstanceDef {
    let mut module = String::new();
    let mut substitutions = Vec::new();
    let mut c = node.walk();
    for ch in node.named_children(&mut c) {
        match ch.kind() {
            "identifier_ref" if module.is_empty() => {
                module = text_of(ch, src).to_string();
            }
            "substitution" => {
                let mut sc = ch.walk();
                let named: Vec<_> = ch
                    .named_children(&mut sc)
                    .filter(|n| !is_comment_or_line(n.kind()) && n.kind() != "gets")
                    .collect();
                if named.len() >= 2 {
                    let lhs = text_of(named[0], src).to_string();
                    let rhs = lower_expr(named[1], src);
                    substitutions.push((lhs, rhs));
                }
            }
            _ => {}
        }
    }
    InstanceDef {
        alias,
        params,
        module,
        substitutions,
        is_local,
        span: span_of(node),
    }
}

fn find_last_expr_child<'a>(node: Node<'a>) -> Option<Node<'a>> {
    let mut c = node.walk();
    let mut last = None;
    for ch in node.named_children(&mut c) {
        if !is_comment_or_line(ch.kind())
            && !matches!(ch.kind(), "def_eq" | "identifier")
        {
            last = Some(ch);
        }
    }
    last
}

fn lower_quant_bound(node: Node<'_>, src: &str) -> QuantBound {
    let mut pats = Vec::new();
    let mut c = node.walk();
    for ch in node.children_by_field_name("intro", &mut c) {
        match ch.kind() {
            "identifier" => pats.push(BoundPat::Ident(text_of(ch, src).to_string())),
            "tuple_of_identifiers" => {
                let mut tc = ch.walk();
                let names = ch
                    .named_children(&mut tc)
                    .filter(|n| n.kind() == "identifier")
                    .map(|n| text_of(n, src).to_string())
                    .collect();
                pats.push(BoundPat::Tuple(names));
            }
            _ => {}
        }
    }
    let domain = node
        .child_by_field_name("set")
        .map(|n| lower_expr(n, src))
        .unwrap_or_else(|| Expr::new(ExprKind::Unsupported("missing bound domain".into()), span_of(node)));
    QuantBound { pats, domain }
}

fn expr_children<'a>(node: Node<'a>) -> Vec<Node<'a>> {
    let mut c = node.walk();
    node.named_children(&mut c)
        .filter(|n| {
            !is_comment_or_line(n.kind())
                && !matches!(
                    n.kind(),
                    "all_map_to"
                        | "maps_to"
                        | "def_eq"
                        | "langle_bracket"
                        | "rangle_bracket"
                        | "rangle_bracket_sub"
                        | "bullet_conj"
                        | "bullet_disj"
                        | "case_box"
                        | "case_arrow"
                        | "label_as"
                        | "set_in"
                )
        })
        .collect()
}

fn lower_expr(node: Node<'_>, src: &str) -> Expr {
    let sp = span_of(node);
    match node.kind() {
        "parentheses" => {
            if let Some(inner) = expr_children(node).into_iter().next() {
                lower_expr(inner, src)
            } else {
                Expr::new(ExprKind::Unsupported(text_of(node, src).into()), sp)
            }
        }
        "label" => {
            if let Some(inner) = node.child_by_field_name("expression") {
                lower_expr(inner, src)
            } else {
                Expr::new(ExprKind::Unsupported(text_of(node, src).into()), sp)
            }
        }
        "boolean" => {
            let b = text_of(node, src) == "TRUE";
            Expr::new(ExprKind::Bool(b), sp)
        }
        "nat_number" => {
            let n = text_of(node, src).parse::<i64>().unwrap_or(0);
            Expr::new(ExprKind::Int(n), sp)
        }
        "hex_number" => {
            let raw = text_of(node, src).trim_start_matches("\\h").trim_start_matches("\\H");
            let n = i64::from_str_radix(raw, 16).unwrap_or(0);
            Expr::new(ExprKind::Int(n), sp)
        }
        "binary_number" => {
            let raw = text_of(node, src).trim_start_matches("\\b").trim_start_matches("\\B");
            let n = i64::from_str_radix(raw, 2).unwrap_or(0);
            Expr::new(ExprKind::Int(n), sp)
        }
        "octal_number" => {
            let raw = text_of(node, src).trim_start_matches("\\o").trim_start_matches("\\O");
            let n = i64::from_str_radix(raw, 8).unwrap_or(0);
            Expr::new(ExprKind::Int(n), sp)
        }
        "string" => {
            let raw = text_of(node, src);
            let inner = raw
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .unwrap_or(raw);
            Expr::new(ExprKind::Str(unescape_tla_str(inner)), sp)
        }
        "nat_number_set" => Expr::new(ExprKind::NatSet, sp),
        "int_number_set" => Expr::new(ExprKind::IntSet, sp),
        "boolean_set" => Expr::new(ExprKind::BoolSet, sp),
        "string_set" => Expr::new(ExprKind::StrSet, sp),
        "identifier_ref" | "identifier" => {
            let t = text_of(node, src);
            match t {
                "TRUE" => Expr::new(ExprKind::Bool(true), sp),
                "FALSE" => Expr::new(ExprKind::Bool(false), sp),
                "BOOLEAN" => Expr::new(ExprKind::BoolSet, sp),
                "Nat" => Expr::new(ExprKind::NatSet, sp),
                "Int" => Expr::new(ExprKind::IntSet, sp),
                "STRING" => Expr::new(ExprKind::StrSet, sp),
                _ => Expr::new(ExprKind::Ident(t.to_string()), sp),
            }
        }
        "prev_func_val" => Expr::new(ExprKind::PrevFuncVal, sp),

        "conj_list" => {
            let mut items = Vec::new();
            let mut c = node.walk();
            for ch in node.named_children(&mut c) {
                if ch.kind() == "conj_item"
                    && let Some(e) = expr_children(ch).into_iter().next()
                {
                    items.push(lower_expr(e, src));
                }
            }
            Expr::new(ExprKind::ConjList(items), sp)
        }
        "disj_list" => {
            let mut items = Vec::new();
            let mut c = node.walk();
            for ch in node.named_children(&mut c) {
                if ch.kind() == "disj_item"
                    && let Some(e) = expr_children(ch).into_iter().next()
                {
                    items.push(lower_expr(e, src));
                }
            }
            Expr::new(ExprKind::DisjList(items), sp)
        }

        "bound_prefix_op" => {
            let sym = node.child_by_field_name("symbol").map(|n| n.kind()).unwrap_or("");
            let rhs = node
                .child_by_field_name("rhs")
                .map(|n| lower_expr(n, src))
                .unwrap_or_else(|| Expr::new(ExprKind::Unsupported("missing rhs".into()), sp));
            let op = match sym {
                "lnot" => PrefixOp::Not,
                "negative" => PrefixOp::Neg,
                "domain" => PrefixOp::Domain,
                "powerset" => PrefixOp::Powerset,
                "union" => PrefixOp::Union,
                "unchanged" => PrefixOp::Unchanged,
                "enabled" => PrefixOp::Enabled,
                "always" => PrefixOp::Always,
                "eventually" => PrefixOp::Eventually,
                _ => {
                    return Expr::new(ExprKind::Unsupported(text_of(node, src).into()), sp);
                }
            };
            // Fold negative integer literal `-1` directly into `Int(-1)`.
            if op == PrefixOp::Neg
                && let ExprKind::Int(n) = rhs.kind
            {
                return Expr::new(ExprKind::Int(-n), sp);
            }
            Expr::new(ExprKind::Prefix(op, Box::new(rhs)), sp)
        }

        "bound_postfix_op" => {
            let sym = node.child_by_field_name("symbol").map(|n| n.kind()).unwrap_or("");
            let lhs = node
                .child_by_field_name("lhs")
                .map(|n| lower_expr(n, src))
                .unwrap_or_else(|| Expr::new(ExprKind::Unsupported("missing lhs".into()), sp));
            match sym {
                "prime" => Expr::new(ExprKind::Postfix(PostfixOp::Prime, Box::new(lhs)), sp),
                _ => Expr::new(ExprKind::Unsupported(text_of(node, src).into()), sp),
            }
        }

        "bound_infix_op" => {
            let sym_node = node.child_by_field_name("symbol");
            let sym = sym_node.map(|n| n.kind()).unwrap_or("");
            let lhs = node
                .child_by_field_name("lhs")
                .map(|n| lower_expr(n, src))
                .unwrap_or_else(|| Expr::new(ExprKind::Unsupported("missing lhs".into()), sp));
            let rhs = node
                .child_by_field_name("rhs")
                .map(|n| lower_expr(n, src))
                .unwrap_or_else(|| Expr::new(ExprKind::Unsupported("missing rhs".into()), sp));
            let op = match sym {
                "land" => InfixOp::And,
                "lor" => InfixOp::Or,
                "implies" => InfixOp::Implies,
                "iff" | "equiv" => InfixOp::Iff,
                "eq" => InfixOp::Eq,
                "neq" => InfixOp::Neq,
                "lt" => InfixOp::Lt,
                "leq" => InfixOp::Le,
                "gt" => InfixOp::Gt,
                "geq" => InfixOp::Ge,
                "in" => InfixOp::In,
                "notin" => InfixOp::NotIn,
                "subseteq" => InfixOp::SubsetEq,
                "cup" => InfixOp::Cup,
                "cap" => InfixOp::Cap,
                "setminus" => InfixOp::SetMinus,
                "dots_2" => InfixOp::Range,
                "plus" => InfixOp::Add,
                "minus" => InfixOp::Sub,
                "mul" => InfixOp::Mul,
                "div" => InfixOp::Div,
                "mod" => InfixOp::Mod,
                "pow" => InfixOp::Pow,
                "circ" => InfixOp::Concat,
                "times" => InfixOp::CartProd,
                "leads_to" => InfixOp::LeadsTo,
                "map_to" => InfixOp::MapTo,
                "compose" => InfixOp::FuncOverride,
                "cdot" => InfixOp::Compose,
                _ => {
                    let raw = sym_node.map(|n| text_of(n, src)).unwrap_or(sym);
                    let fname = sanitize_custom_op_name(raw);
                    return Expr::new(
                        ExprKind::Apply {
                            callee: Box::new(Expr::new(ExprKind::Ident(fname), sp)),
                            args: vec![lhs, rhs],
                        },
                        sp,
                    );
                }
            };
            Expr::new(ExprKind::Infix(op, Box::new(lhs), Box::new(rhs)), sp)
        }

        "bound_op" => {
            let callee = node
                .child_by_field_name("name")
                .map(|n| lower_expr(n, src))
                .unwrap_or_else(|| Expr::new(ExprKind::Unsupported("missing callee".into()), sp));
            let mut args = Vec::new();
            let mut c = node.walk();
            for ch in node.children_by_field_name("parameter", &mut c) {
                if ch.is_named() {
                    args.push(lower_expr(ch, src));
                }
            }
            Expr::new(
                ExprKind::Apply {
                    callee: Box::new(callee),
                    args,
                },
                sp,
            )
        }

        "prefixed_op" => {
            let mut prefix = Vec::new();
            if let Some(p) = node.child_by_field_name("prefix") {
                let mut c = p.walk();
                for ch in p.named_children(&mut c) {
                    prefix.push(text_of(ch, src).trim_end_matches('!').to_string());
                }
            }
            let op = node
                .child_by_field_name("op")
                .map(|n| lower_expr(n, src))
                .unwrap_or_else(|| Expr::new(ExprKind::Unsupported("missing prefixed op".into()), sp));
            Expr::new(
                ExprKind::ModuleRef {
                    prefix,
                    op: Box::new(op),
                },
                sp,
            )
        }

        "subexpression" => {
            let mut prefix = Vec::new();
            let mut nav: Option<Expr> = None;
            let mut c = node.walk();
            for ch in node.named_children(&mut c) {
                match ch.kind() {
                    "subexpr_prefix" => {
                        let mut pc = ch.walk();
                        for pch in ch.named_children(&mut pc) {
                            let raw = text_of(pch, src).trim_end_matches('!').to_string();
                            if !raw.is_empty() {
                                prefix.push(raw);
                            }
                        }
                    }
                    "subexpr_tree_nav" => {
                        let raw = text_of(ch, src).trim();
                        if let Ok(n) = raw.parse::<i64>() {
                            nav = Some(Expr::new(ExprKind::Int(n), span_of(ch)));
                        } else {
                            nav = Some(Expr::new(ExprKind::Ident(raw.to_string()), span_of(ch)));
                        }
                    }
                    _ => {}
                }
            }
            let op = nav.unwrap_or_else(|| Expr::new(ExprKind::Unsupported(text_of(node, src).into()), sp));
            Expr::new(
                ExprKind::ModuleRef {
                    prefix,
                    op: Box::new(op),
                },
                sp,
            )
        }

        "bounded_quantification" => {
            let kind = match node.child_by_field_name("quantifier").map(|n| n.kind()) {
                Some("exists") => QuantKind::Exists,
                _ => QuantKind::Forall,
            };
            let mut bounds = Vec::new();
            let mut c = node.walk();
            for ch in node.children_by_field_name("bound", &mut c) {
                if ch.kind() == "quantifier_bound" {
                    bounds.push(lower_quant_bound(ch, src));
                }
            }
            let body = node
                .child_by_field_name("expression")
                .map(|n| lower_expr(n, src))
                .unwrap_or_else(|| Expr::new(ExprKind::Unsupported("missing quant body".into()), sp));
            Expr::new(
                ExprKind::Quant {
                    kind,
                    bounds,
                    body: Box::new(body),
                },
                sp,
            )
        }

        "unbounded_quantification" => {
            let kind = match node.child_by_field_name("quantifier").map(|n| n.kind()) {
                Some("exists" | "temporal_exists") => QuantKind::Exists,
                _ => QuantKind::Forall,
            };
            let mut vars = Vec::new();
            let mut c = node.walk();
            for ch in node.children_by_field_name("intro", &mut c) {
                if ch.kind() == "identifier" {
                    vars.push(text_of(ch, src).to_string());
                }
            }
            let body = node
                .child_by_field_name("expression")
                .map(|n| lower_expr(n, src))
                .unwrap_or_else(|| Expr::new(ExprKind::Unsupported("missing quant body".into()), sp));
            Expr::new(
                ExprKind::UnboundedQuant {
                    kind,
                    vars,
                    body: Box::new(body),
                },
                sp,
            )
        }

        "choose" => {
            let pat = match node.child_by_field_name("intro") {
                Some(n) if n.kind() == "tuple_of_identifiers" => {
                    let mut tc = n.walk();
                    let names = n
                        .named_children(&mut tc)
                        .filter(|x| x.kind() == "identifier")
                        .map(|x| text_of(x, src).to_string())
                        .collect();
                    BoundPat::Tuple(names)
                }
                Some(n) => BoundPat::Ident(text_of(n, src).to_string()),
                None => BoundPat::Ident("_".to_string()),
            };
            let domain = node.child_by_field_name("set").map(|n| Box::new(lower_expr(n, src)));
            let body = node
                .child_by_field_name("expression")
                .map(|n| lower_expr(n, src))
                .unwrap_or_else(|| Expr::new(ExprKind::Unsupported("missing choose body".into()), sp));
            Expr::new(
                ExprKind::Choose {
                    pat,
                    domain,
                    body: Box::new(body),
                },
                sp,
            )
        }

        "if_then_else" => {
            let cond = node
                .child_by_field_name("if")
                .map(|n| lower_expr(n, src))
                .unwrap_or_else(|| Expr::new(ExprKind::Bool(false), sp));
            let then_br = node
                .child_by_field_name("then")
                .map(|n| lower_expr(n, src))
                .unwrap_or_else(|| Expr::new(ExprKind::Bool(false), sp));
            let else_br = node
                .child_by_field_name("else")
                .map(|n| lower_expr(n, src))
                .unwrap_or_else(|| Expr::new(ExprKind::Bool(false), sp));
            Expr::new(
                ExprKind::If {
                    cond: Box::new(cond),
                    then_br: Box::new(then_br),
                    else_br: Box::new(else_br),
                },
                sp,
            )
        }

        "case" => {
            let mut arms = Vec::new();
            let mut other = None;
            let mut c = node.walk();
            for ch in node.named_children(&mut c) {
                match ch.kind() {
                    "case_arm" => {
                        let kids = expr_children(ch);
                        if kids.len() >= 2 {
                            arms.push((lower_expr(kids[0], src), lower_expr(kids[1], src)));
                        }
                    }
                    "other_arm" => {
                        if let Some(e) = expr_children(ch).into_iter().next() {
                            other = Some(Box::new(lower_expr(e, src)));
                        }
                    }
                    _ => {}
                }
            }
            Expr::new(ExprKind::Case { arms, other }, sp)
        }

        "let_in" => {
            let mut defs = Vec::new();
            let mut c = node.walk();
            for ch in node.children_by_field_name("definitions", &mut c) {
                match ch.kind() {
                    "operator_definition" => defs.push(lower_op_def(ch, src, true)),
                    "function_definition" => defs.push(lower_func_def(ch, src, true)),
                    _ => {}
                }
            }
            let body = node
                .child_by_field_name("expression")
                .map(|n| lower_expr(n, src))
                .unwrap_or_else(|| Expr::new(ExprKind::Unsupported("missing let body".into()), sp));
            Expr::new(
                ExprKind::Let {
                    defs,
                    body: Box::new(body),
                },
                sp,
            )
        }

        "finite_set_literal" => {
            let elems = expr_children(node).into_iter().map(|n| lower_expr(n, src)).collect();
            Expr::new(ExprKind::SetLit(elems), sp)
        }

        "set_filter" => {
            let bound = node
                .child_by_field_name("generator")
                .map(|n| lower_quant_bound(n, src))
                .unwrap_or_else(|| QuantBound {
                    pats: vec![],
                    domain: Expr::new(ExprKind::SetLit(vec![]), sp),
                });
            let filter = node
                .child_by_field_name("filter")
                .map(|n| lower_expr(n, src))
                .unwrap_or_else(|| Expr::new(ExprKind::Bool(true), sp));
            Expr::new(
                ExprKind::SetFilter {
                    bound: Box::new(bound),
                    filter: Box::new(filter),
                },
                sp,
            )
        }

        "set_map" => {
            let expr = node
                .child_by_field_name("map")
                .map(|n| lower_expr(n, src))
                .unwrap_or_else(|| Expr::new(ExprKind::Unsupported("missing set_map expr".into()), sp));
            let mut bounds = Vec::new();
            let mut c = node.walk();
            for ch in node.children_by_field_name("generator", &mut c) {
                if ch.kind() == "quantifier_bound" {
                    bounds.push(lower_quant_bound(ch, src));
                }
            }
            Expr::new(
                ExprKind::SetMap {
                    expr: Box::new(expr),
                    bounds,
                },
                sp,
            )
        }

        "function_literal" => {
            let mut bounds = Vec::new();
            let mut body_node = None;
            let mut c = node.walk();
            for ch in node.named_children(&mut c) {
                if is_comment_or_line(ch.kind()) || ch.kind() == "all_map_to" {
                    continue;
                }
                if ch.kind() == "quantifier_bound" {
                    bounds.push(lower_quant_bound(ch, src));
                } else {
                    body_node = Some(ch);
                }
            }
            let body = body_node
                .map(|n| lower_expr(n, src))
                .unwrap_or_else(|| Expr::new(ExprKind::Unsupported("missing func body".into()), sp));
            Expr::new(
                ExprKind::FuncLit {
                    bounds,
                    body: Box::new(body),
                },
                sp,
            )
        }

        "set_of_functions" => {
            let kids = expr_children(node);
            if kids.len() >= 2 {
                Expr::new(
                    ExprKind::FuncSet {
                        domain: Box::new(lower_expr(kids[0], src)),
                        codomain: Box::new(lower_expr(kids[1], src)),
                    },
                    sp,
                )
            } else {
                Expr::new(ExprKind::Unsupported(text_of(node, src).into()), sp)
            }
        }

        "function_evaluation" => {
            let kids = expr_children(node);
            if kids.len() >= 2 {
                let base = lower_expr(kids[0], src);
                let args = kids[1..].iter().map(|&k| lower_expr(k, src)).collect();
                Expr::new(
                    ExprKind::FuncApply {
                        base: Box::new(base),
                        args,
                    },
                    sp,
                )
            } else {
                Expr::new(ExprKind::Unsupported(text_of(node, src).into()), sp)
            }
        }

        "record_literal" => {
            let mut fields = Vec::new();
            let mut c = node.walk();
            let kids: Vec<_> = node
                .named_children(&mut c)
                .filter(|n| !is_comment_or_line(n.kind()) && n.kind() != "all_map_to")
                .collect();
            let mut i = 0;
            while i + 1 < kids.len() {
                let fname = text_of(kids[i], src).to_string();
                let fval = lower_expr(kids[i + 1], src);
                fields.push((fname, fval));
                i += 2;
            }
            Expr::new(ExprKind::RecordLit(fields), sp)
        }

        "set_of_records" => {
            let mut fields = Vec::new();
            let mut c = node.walk();
            let kids: Vec<_> = node
                .named_children(&mut c)
                .filter(|n| !is_comment_or_line(n.kind()))
                .collect();
            let mut i = 0;
            while i + 1 < kids.len() {
                let fname = text_of(kids[i], src).to_string();
                let fset = lower_expr(kids[i + 1], src);
                fields.push((fname, fset));
                i += 2;
            }
            Expr::new(ExprKind::RecordSet(fields), sp)
        }

        "record_value" => {
            let kids = expr_children(node);
            if kids.len() >= 2 {
                let base = lower_expr(kids[0], src);
                let field = text_of(kids[1], src).to_string();
                Expr::new(ExprKind::FieldAccess(Box::new(base), field), sp)
            } else {
                Expr::new(ExprKind::Unsupported(text_of(node, src).into()), sp)
            }
        }

        "tuple_literal" => {
            let elems = expr_children(node).into_iter().map(|n| lower_expr(n, src)).collect();
            Expr::new(ExprKind::TupleLit(elems), sp)
        }

        "except" => {
            let base = node
                .child_by_field_name("expr_to_update")
                .map(|n| lower_expr(n, src))
                .unwrap_or_else(|| Expr::new(ExprKind::Unsupported("missing except base".into()), sp));
            let mut updates = Vec::new();
            let mut c = node.walk();
            for ch in node.named_children(&mut c) {
                if ch.kind() == "except_update" {
                    let mut path = Vec::new();
                    let mut sc = ch.walk();
                    for spec in ch.children_by_field_name("update_specifier", &mut sc) {
                        if spec.kind() == "except_update_specifier" {
                            let mut spc = spec.walk();
                            for step in spec.named_children(&mut spc) {
                                match step.kind() {
                                    "except_update_fn_appl" => {
                                        let args = expr_children(step)
                                            .into_iter()
                                            .map(|n| lower_expr(n, src))
                                            .collect();
                                        path.push(ExceptStep::Index(args));
                                    }
                                    "except_update_record_field" => {
                                        if let Some(f) = expr_children(step).into_iter().next() {
                                            path.push(ExceptStep::Field(text_of(f, src).to_string()));
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                    let val = ch
                        .child_by_field_name("new_val")
                        .map(|n| lower_expr(n, src))
                        .unwrap_or_else(|| {
                            Expr::new(ExprKind::Unsupported("missing except val".into()), span_of(ch))
                        });
                    updates.push(ExceptUpdate { path, value: val });
                }
            }
            Expr::new(
                ExprKind::Except {
                    base: Box::new(base),
                    updates,
                },
                sp,
            )
        }

        "fairness" => {
            let raw = text_of(node, src);
            let strong = raw.starts_with("SF_");
            let kids = expr_children(node);
            if kids.len() >= 2 {
                Expr::new(
                    ExprKind::Fairness {
                        strong,
                        vars: Box::new(lower_expr(kids[0], src)),
                        action: Box::new(lower_expr(kids[1], src)),
                    },
                    sp,
                )
            } else {
                Expr::new(ExprKind::Unsupported(raw.into()), sp)
            }
        }

        "step_expr_or_stutter" | "step_expr_no_stutter" => {
            let no_stutter = node.kind() == "step_expr_no_stutter";
            let kids = expr_children(node);
            if kids.len() >= 2 {
                Expr::new(
                    ExprKind::Stutter {
                        no_stutter,
                        action: Box::new(lower_expr(kids[0], src)),
                        vars: Box::new(lower_expr(kids[1], src)),
                    },
                    sp,
                )
            } else {
                Expr::new(ExprKind::Unsupported(text_of(node, src).into()), sp)
            }
        }

        "lambda" => {
            let mut params = Vec::new();
            let mut body_node = None;
            let mut c = node.walk();
            for ch in node.named_children(&mut c) {
                if is_comment_or_line(ch.kind()) {
                    continue;
                }
                if ch.kind() == "identifier" {
                    params.push(text_of(ch, src).to_string());
                } else {
                    body_node = Some(ch);
                }
            }
            let body = body_node
                .map(|n| lower_expr(n, src))
                .unwrap_or_else(|| Expr::new(ExprKind::Unsupported("missing lambda body".into()), sp));
            Expr::new(
                ExprKind::Lambda {
                    params,
                    body: Box::new(body),
                },
                sp,
            )
        }

        _ => Expr::new(ExprKind::Unsupported(text_of(node, src).into()), sp),
    }
}

fn unescape_tla_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some('r') => out.push('\r'),
                Some('"') => out.push('"'),
                Some('\\') => out.push('\\'),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => out.push('\\'),
            }
        } else {
            out.push(c);
        }
    }
    out
}
