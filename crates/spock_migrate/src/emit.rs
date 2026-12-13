//! Idiomatic, optimizing Spock code emitter with formatting and type-check validation.

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::action::{
    FairnessSpec, SpecStructure, SplitTagVar, analyze_tag_set_splitting, collect_unchanged_vars,
    detect_inline_subactions, extract_symmetry_types, extract_tag_guard, free_idents,
    is_action_disjunction, is_action_expr, primed_refs, subst_expr, unpack_spec,
};
use crate::ast::*;
use crate::cfg::TlcConfig;
use crate::infer::{
    Diagnostic, Ty, TypeEnv, is_type_invariant_name, split_conjuncts, split_disjuncts, to_snake,
};

#[derive(Clone, Debug)]
pub struct EmitOptions {
    /// Model name to emit in `model <name> { .. }`.
    pub model_name: Option<String>,
    /// Enable semantics-preserving Spock optimizations (tag-set splitting, TypeOK elision,
    /// guard hoisting, small-set disjunction, emptiness/exists rewrites, etc.).
    pub optimize: bool,
    /// Keep `TypeOK` in `invariants = [...]` even when statically enforced by `State` types.
    pub keep_typeok: bool,
    /// Source filename for header comment.
    pub source_name: Option<String>,
}

impl Default for EmitOptions {
    fn default() -> Self {
        Self { model_name: None, optimize: true, keep_typeok: false, source_name: None }
    }
}

#[derive(Clone, Debug)]
pub struct EmitOutput {
    pub code: String,
    pub formatted: bool,
    pub typecheck_errors: Vec<String>,
    pub diagnostics: Vec<Diagnostic>,
    pub optimizations_applied: Vec<String>,
}

struct Emitter<'a> {
    module: &'a TlaModule,
    cfg: &'a TlcConfig,
    env: &'a TypeEnv,
    opts: &'a EmitOptions,
    defs: HashMap<&'a str, &'a OpDef>,
    var_set: HashSet<&'a str>,
    spec: SpecStructure,
    inline_subactions: HashSet<String>,
    split_vars: HashMap<String, SplitTagVar>,
    /// TLA+ op name -> Spock method/fn name.
    op_names: HashMap<String, String>,
    /// TLA+ var name -> Spock State field name.
    var_names: HashMap<String, String>,
    /// Optimizations log for user visibility.
    opts_applied: Vec<String>,
    /// Extra diagnostics collected during emission.
    diagnostics: Vec<Diagnostic>,
}

/// Scope context while emitting expressions inside a function/action.
#[derive(Clone)]
struct Scope {
    in_state_method: bool,
    in_step_prop: bool,
    /// Local variable renames: TLA+ name -> Spock name.
    locals: HashMap<String, String>,
    /// Local variable inferred types (for Option wrapping, enum disambiguation, Seq 1->0 indexing).
    local_tys: HashMap<String, Ty>,
    /// Substitutions for primed variables that were bound via `let x_next = ...;` (topo-sort).
    primed_locals: HashMap<String, String>,
    /// Current `@` replacement inside `EXCEPT`.
    at_expr: Option<String>,
    /// Type of `@` inside `EXCEPT` (so `@[2]` on a Tuple emits `.1`!).
    at_ty: Option<Ty>,
    /// Variable bound via `require let Variant { f1, f2 } = m;` -> map `m` -> (field -> local).
    destructured_fields: HashMap<String, HashMap<String, String>>,
}

impl Scope {
    fn new(in_state_method: bool) -> Self {
        Self {
            in_state_method,
            in_step_prop: false,
            locals: HashMap::new(),
            local_tys: HashMap::new(),
            primed_locals: HashMap::new(),
            at_expr: None,
            at_ty: None,
            destructured_fields: HashMap::new(),
        }
    }
}

pub fn emit_spock(
    module: &TlaModule,
    cfg: &TlcConfig,
    env: &TypeEnv,
    opts: &EmitOptions,
) -> EmitOutput {
    let defs: HashMap<&str, &OpDef> = module.defs.iter().map(|d| (d.name.as_str(), d)).collect();
    let var_set: HashSet<&str> = module.variables.iter().map(String::as_str).collect();
    let spec = unpack_spec(module, cfg);
    let inline_subactions = detect_inline_subactions(module, env, &spec);
    let split_vars = analyze_tag_set_splitting(module, env, opts.optimize);

    let mut op_names = HashMap::new();
    let mut used_names: HashSet<String> = HashSet::new();
    // Reserve `init` and `next` first.
    if let Some(i) = &spec.init_op {
        op_names.insert(i.clone(), "init".into());
        used_names.insert("init".into());
    }
    if let Some(n) = &spec.next_op {
        op_names.insert(n.clone(), "next".into());
        used_names.insert("next".into());
    }
    for d in &module.defs {
        if op_names.contains_key(&d.name) {
            continue;
        }
        let base = to_snake(&d.name);
        let mut sname = base.clone();
        if used_names.contains(&sname) {
            let suffix =
                if env.ops.get(&d.name).is_some_and(|s| s.is_action) { "act" } else { "fn" };
            sname = format!("{base}_{suffix}");
            let mut n = 2;
            while used_names.contains(&sname) {
                sname = format!("{base}_{n}");
                n += 1;
            }
        }
        used_names.insert(sname.clone());
        op_names.insert(d.name.clone(), sname);
    }

    let mut var_names = HashMap::new();
    for v in &module.variables {
        var_names.insert(v.clone(), to_snake(v));
    }

    let mut opts_applied = Vec::new();
    if !split_vars.is_empty() {
        for sv in split_vars.values() {
            opts_applied.push(format!(
                "tag-set splitting: split `{}` into {} per-tag sets",
                sv.tla_var,
                sv.tags.len()
            ));
        }
    }
    if !env.enums.is_empty() {
        opts_applied.push(format!(
            "string-set enums: synthesized {} compact unit enum(s)",
            env.enums.len()
        ));
    }
    if !env.sentinels.is_empty() {
        opts_applied.push("sentinel collapse: lowered None sentinel to Option<T>".into());
    }

    let mut em = Emitter {
        module,
        cfg,
        env,
        opts,
        defs,
        var_set,
        spec,
        inline_subactions,
        split_vars,
        op_names,
        var_names,
        opts_applied,
        diagnostics: env.diagnostics.clone(),
    };

    let raw = em.render_file();

    // Format with `spock_syntax::format`!
    let (code, formatted) = match spock_syntax::format(&raw) {
        Ok(pretty) => (pretty, true),
        Err(_) => (raw, false),
    };

    // Self-check with `spock_types::load_all`!
    let typecheck_errors = match spock_types::load_all("migrated.spock", &code, None) {
        Ok(_) => vec![],
        Err(errs) => errs.into_iter().map(|d| d.message).collect(),
    };

    EmitOutput {
        code,
        formatted,
        typecheck_errors,
        diagnostics: em.diagnostics,
        optimizations_applied: em.opts_applied,
    }
}

impl<'a> Emitter<'a> {
    fn render_file(&mut self) -> String {
        let mut out = String::new();
        let src_label = self.opts.source_name.as_deref().unwrap_or(&self.module.name);
        out.push_str(&format!("// Migrated from {src_label} by `spock migrate`.\n\n"));

        // 1. Atom types (`type RM;`).
        for at in self.env.atom_types.values() {
            out.push_str(&format!("type {};\n\n", at.spock_name));
        }

        // 2. Constants (`const N: Int;`).
        for ci in self.env.consts.values() {
            out.push_str(&format!("const {}: {};\n\n", ci.spock_name, ci.ty.render()));
        }

        // 3. Type aliases (`type Node = 0..N;`).
        for (name, ty) in &self.env.aliases {
            out.push_str(&format!("type {name} = {};\n\n", ty.render()));
        }

        // 4. Unit enums (`type Color = | White | Black`).
        for ed in self.env.enums.values() {
            let variants: Vec<String> = ed.variants.iter().map(|(_, v)| format!("| {v}")).collect();
            out.push_str(&format!("type {} = {}\n\n", ed.name, variants.join(" ")));
        }

        // 5. Tagged enums (skip those completely replaced by tag-set splitting!).
        let split_enum_names: HashSet<&str> =
            self.split_vars.values().map(|sv| sv.enum_name.as_str()).collect();
        for te in self.env.tagged_enums.values() {
            if split_enum_names.contains(te.name.as_str()) {
                continue;
            }
            let variants: Vec<String> = te
                .variants
                .iter()
                .map(|v| {
                    if v.fields.is_empty() {
                        format!("| {}", v.ctor_name)
                    } else {
                        let fs: Vec<String> = v
                            .fields
                            .iter()
                            .map(|(fnm, ft)| format!("{}: {}", to_snake(fnm), ft.render()))
                            .collect();
                        format!("| {} {{ {} }}", v.ctor_name, fs.join(", "))
                    }
                })
                .collect();
            out.push_str(&format!("type {} = {}\n\n", te.name, variants.join(" ")));
        }

        // 6. Structs from plain record sets AND split tag-set buckets.
        for sd in self.env.structs.values() {
            let fs: Vec<String> = sd
                .fields
                .iter()
                .map(|(fnm, ft)| format!("    {}: {},", to_snake(fnm), ft.render()))
                .collect();
            out.push_str(&format!("struct {} {{\n{}\n}}\n\n", sd.name, fs.join("\n")));
        }
        for sv in self.split_vars.values() {
            for b in sv.tags.values() {
                if let Some(sname) = &b.struct_name {
                    let fs: Vec<String> = b
                        .fields
                        .iter()
                        .map(|(fnm, ft)| format!("    {}: {},", to_snake(fnm), ft.render()))
                        .collect();
                    out.push_str(&format!("struct {sname} {{\n{}\n}}\n\n", fs.join("\n")));
                }
            }
        }

        // 7. Pure top-level helper functions & ASSUME predicates.
        let mut assumption_fns = Vec::new();
        for (idx, a) in self.module.assumes.iter().enumerate() {
            // Skip TLAPS theorem-reference assumptions like `ASSUME QuorumNonEmpty!:`.
            if matches!(a.expr.kind, ExprKind::ModuleRef { .. }) {
                continue;
            }
            let fname = a
                .name
                .as_deref()
                .map(to_snake)
                .unwrap_or_else(|| format!("assumption_{}", idx + 1));
            let scope = Scope::new(false);
            let body = self.emit_expr(&a.expr, &scope, Some(&Ty::Bool));
            out.push_str(&format!("fn {fname}() -> Bool {{\n    {body}\n}}\n\n"));
            assumption_fns.push(fname);
        }

        // Pure helper operators (don't use state, not actions, not temporal, not types/MC wrappers/vars/Spec).
        let skip_ops = self.compute_skipped_ops();
        for def in &self.module.defs {
            if skip_ops.contains(&def.name) {
                continue;
            }
            let Some(sig) = self.env.ops.get(&def.name) else {
                continue;
            };
            if !sig.uses_state && !sig.is_action && !sig.is_temporal {
                self.emit_fn(def, sig, false, &mut out);
            }
        }

        // 8. `struct State { ... }`
        out.push_str("struct State {\n");
        for v in &self.module.variables {
            if let Some(sv) = self.split_vars.get(v) {
                for b in sv.tags.values() {
                    if let Some(sname) = &b.struct_name {
                        out.push_str(&format!("    {}: Set<{sname}>,\n", b.field_name));
                    } else {
                        out.push_str(&format!("    {}: Bool,\n", b.field_name));
                    }
                }
            } else {
                let ty = self.env.vars.get(v).cloned().unwrap_or(Ty::Int);
                out.push_str(&format!("    {}: {},\n", self.var_names[v], ty.render()));
            }
        }
        out.push_str("}\n\n");

        // 9. `impl State { ... }`
        out.push_str("impl State {\n");

        // 9a. `action init() -> State`
        if let Some(init_name) = self.spec.init_op.clone()
            && let Some(&init_def) = self.defs.get(init_name.as_str())
        {
            self.emit_init_action(init_def, &mut out);
        }

        // 9b. Helper actions (excluding Init, Next, inline subactions, Spec).
        let next_name = self.spec.next_op.clone();
        for def in &self.module.defs {
            if skip_ops.contains(&def.name)
                || self.spec.init_op.as_deref() == Some(&def.name)
                || next_name.as_deref() == Some(&def.name)
                || self.inline_subactions.contains(&def.name)
            {
                continue;
            }
            let Some(sig) = self.env.ops.get(&def.name) else {
                continue;
            };
            if sig.is_action && !sig.is_temporal {
                self.emit_action(def, sig, &mut out);
            }
        }

        // 9c. `action next(self) -> State`
        if let Some(nn) = &next_name
            && let Some(&next_def) = self.defs.get(nn.as_str())
            && let Some(sig) = self.env.ops.get(nn)
        {
            self.emit_action(next_def, sig, &mut out);
        }

        // 9d. State functions, invariants, constraints, step properties, temporal properties.
        for def in &self.module.defs {
            if skip_ops.contains(&def.name)
                || self.spec.init_op.as_deref() == Some(&def.name)
                || next_name.as_deref() == Some(&def.name)
            {
                continue;
            }
            let Some(sig) = self.env.ops.get(&def.name) else {
                continue;
            };
            if !sig.is_action && (sig.uses_state || sig.is_temporal || sig.is_step_prop) {
                if sig.is_step_prop {
                    self.emit_step_prop_fn(def, &mut out);
                } else if sig.is_temporal {
                    self.emit_temporal_fn(def, &mut out);
                } else {
                    self.emit_fn(def, sig, true, &mut out);
                }
            }
        }

        out.push_str("}\n\n");

        // 10. `model <name> { ... }`
        self.emit_model(&assumption_fns, &mut out);

        out
    }

    fn compute_skipped_ops(&self) -> HashSet<String> {
        let mut skip = HashSet::new();
        // Skip type definitions, sentinels, `vars == <<...>>`, `Spec`, ALIAS, SYMMETRY, MC wrappers,
        // and fully-covered TypeOK (when optimizing).
        for k in self.env.set_def_types.keys() {
            skip.insert(k.clone());
        }
        for k in self.env.sentinels.keys() {
            skip.insert(k.clone());
        }
        if let Some(s) = &self.cfg.specification {
            skip.insert(s.clone());
        }
        if let Some(sym) = &self.cfg.symmetry {
            skip.insert(sym.clone());
        }
        if let Some(al) = &self.cfg.alias {
            skip.insert(al.clone());
        }
        for d in &self.module.defs {
            if (d.name == "vars" || d.name == "Spec" || d.name.ends_with("Spec"))
                && (matches!(d.body.kind, ExprKind::TupleLit(_))
                    || (self.env.ops.get(&d.name).is_some_and(|s| s.is_temporal)
                        && !self.cfg.properties.contains(&d.name)))
            {
                skip.insert(d.name.clone());
            }
            if d.name == "Alias" || d.name == "Symmetry" {
                skip.insert(d.name.clone());
            }
            if d.name.starts_with("MC")
                && !self.cfg.invariants.contains(&d.name)
                && !self.cfg.properties.contains(&d.name)
                && !self.cfg.constraints.contains(&d.name)
            {
                skip.insert(d.name.clone());
            }
            // Skip `TypeOK` if statically covered by State types (unless `--keep-typeok`).
            if !self.opts.keep_typeok
                && is_type_invariant_name(&d.name)
                && self.is_typeok_fully_covered(d)
            {
                skip.insert(d.name.clone());
            }
        }

        // Dead-operator elimination when a `.cfg` root exists: keep only ops reachable from
        // Init, Next, Fairness, ASSUMEs, invariants, constraints, action_constraints, properties, view.
        let has_cfg_roots =
            self.cfg.specification.is_some() || self.cfg.init.is_some() || self.cfg.next.is_some();
        if has_cfg_roots {
            let reachable = self.compute_reachable_ops(&skip);
            for d in &self.module.defs {
                if !reachable.contains(&d.name) {
                    skip.insert(d.name.clone());
                }
            }
        }

        skip
    }

    fn compute_reachable_ops(&self, pre_skipped: &HashSet<String>) -> HashSet<String> {
        let mut reachable = HashSet::new();
        let mut queue: Vec<String> = Vec::new();
        let enqueue = |name: &str, q: &mut Vec<String>, r: &mut HashSet<String>| {
            if !pre_skipped.contains(name) && r.insert(name.to_string()) {
                q.push(name.to_string());
            }
        };

        if let Some(i) = &self.spec.init_op {
            enqueue(i, &mut queue, &mut reachable);
        }
        if let Some(n) = &self.spec.next_op {
            enqueue(n, &mut queue, &mut reachable);
        }
        for inv in &self.cfg.invariants {
            if self.spec.init_op.as_deref() != Some(inv.as_str()) {
                enqueue(inv, &mut queue, &mut reachable);
            }
        }
        for c in &self.cfg.constraints {
            enqueue(c, &mut queue, &mut reachable);
        }
        for ac in &self.cfg.action_constraints {
            enqueue(ac, &mut queue, &mut reachable);
        }
        for p in &self.cfg.properties {
            if let Some(def) = self.defs.get(p.as_str())
                && matches!(def.body.kind, ExprKind::ModuleRef { .. })
                && crate::infer::resolve_subexpr_ref(
                    match &def.body.kind {
                        ExprKind::ModuleRef { prefix, .. } => prefix,
                        _ => &[],
                    },
                    match &def.body.kind {
                        ExprKind::ModuleRef { op, .. } => op,
                        _ => unreachable!(),
                    },
                    &self.defs_owned(),
                )
                .is_none()
            {
                continue;
            }
            enqueue(p, &mut queue, &mut reachable);
        }
        if let Some(v) = &self.cfg.view {
            enqueue(v, &mut queue, &mut reachable);
        }
        for a in &self.module.assumes {
            let mut ids = HashSet::new();
            free_idents(&a.expr, &mut ids);
            for id in ids {
                if self.defs.contains_key(id.as_str()) {
                    enqueue(&id, &mut queue, &mut reachable);
                }
            }
        }
        for f in &self.spec.fairness {
            let mut ids = HashSet::new();
            free_idents(&f.action, &mut ids);
            for b in &f.binders {
                free_idents(&b.domain, &mut ids);
            }
            for id in ids {
                if self.defs.contains_key(id.as_str()) {
                    enqueue(&id, &mut queue, &mut reachable);
                }
            }
        }

        let defs_owned = self.defs_owned();
        while let Some(cur) = queue.pop() {
            let Some(&def) = self.defs.get(cur.as_str()) else {
                continue;
            };
            let mut ids = HashSet::new();
            collect_referenced_ops(&def.body, &defs_owned, &mut ids);
            for id in ids {
                if self.defs.contains_key(id.as_str()) {
                    enqueue(&id, &mut queue, &mut reachable);
                }
            }
        }
        reachable
    }

    fn defs_owned(&self) -> HashMap<String, &'a OpDef> {
        self.defs.iter().map(|(&k, &v)| (k.to_string(), v)).collect()
    }

    fn is_typeok_fully_covered(&self, def: &OpDef) -> bool {
        let conjs = split_conjuncts(&def.body);
        !conjs.is_empty() && conjs.iter().all(|c| match &c.kind {
            ExprKind::Infix(InfixOp::In | InfixOp::SubsetEq, lhs, _) => {
                matches!(&lhs.kind, ExprKind::Ident(v) if self.env.typeok_covered_vars.contains(v))
            }
            ExprKind::Ident(name) if is_type_invariant_name(name) => {
                self.defs.get(name.as_str()).is_some_and(|d| self.is_typeok_fully_covered(d))
            }
            _ => false,
        })
    }

    fn emit_fn(
        &mut self,
        def: &OpDef,
        sig: &crate::infer::OpSig,
        is_method: bool,
        out: &mut String,
    ) {
        let fname = self.op_names[&def.name].clone();
        let mut scope = Scope::new(is_method);
        let mut param_strs = Vec::new();
        if is_method {
            param_strs.push("self".to_string());
        }
        for (pname, pty) in &sig.params {
            let sp = to_snake(pname);
            scope.locals.insert(pname.clone(), sp.clone());
            scope.local_tys.insert(pname.clone(), pty.clone());
            param_strs.push(format!("{sp}: {}", pty.render()));
        }
        let body = self.emit_expr(&def.body, &scope, Some(&sig.ret));
        let indent = if is_method { "    " } else { "" };
        out.push_str(&format!(
            "{indent}fn {fname}({}) -> {} {{\n{indent}    {body}\n{indent}}}\n\n",
            param_strs.join(", "),
            sig.ret.render()
        ));
    }

    fn emit_step_prop_fn(&mut self, def: &OpDef, out: &mut String) {
        let fname = self.op_names[&def.name].clone();
        let inner = match &def.body.kind {
            ExprKind::Prefix(PrefixOp::Always, boxed) => match &boxed.kind {
                ExprKind::Stutter { action, .. } => action.as_ref(),
                _ => &def.body,
            },
            _ => &def.body,
        };
        let mut scope = Scope::new(true);
        scope.in_step_prop = true;
        let body = self.emit_expr(inner, &scope, Some(&Ty::Bool));
        out.push_str(&format!(
            "    fn {fname}(self, next: State) -> Bool {{\n        {body}\n    }}\n\n"
        ));
    }

    fn emit_temporal_fn(&mut self, def: &OpDef, out: &mut String) {
        let fname = self.op_names[&def.name].clone();
        let body = self.emit_temporal_expr(&def.body);
        out.push_str(&format!("    fn {fname}() -> Temporal {{\n        {body}\n    }}\n\n"));
    }

    fn emit_temporal_expr(&mut self, expr: &Expr) -> String {
        match &expr.kind {
            ExprKind::Infix(InfixOp::LeadsTo, a, b) => {
                let lhs = self.emit_state_pred_arg(a);
                let rhs = self.emit_state_pred_arg(b);
                format!("leads_to({lhs}, {rhs})")
            }
            ExprKind::Prefix(PrefixOp::Always, inner) => {
                format!("always({})", self.emit_temporal_arg(inner))
            }
            ExprKind::Prefix(PrefixOp::Eventually, inner) => {
                format!("eventually({})", self.emit_temporal_arg(inner))
            }
            ExprKind::Quant { kind: QuantKind::Forall, bounds, body } => {
                let scope = Scope::new(false);
                let bs = self.emit_binders(bounds, &scope);
                let inner = self.emit_temporal_expr(body);
                format!("all {bs} {{ {inner} }}")
            }
            ExprKind::If { cond, then_br, else_br } => {
                let c_pos = self.emit_state_pred_arg(cond);
                let c_neg = if c_pos.starts_with("fn(st: State) {") {
                    let scope = Scope::new(true);
                    let body =
                        self.emit_expr(cond, &scope, Some(&Ty::Bool)).replace("self.", "st.");
                    format!("fn(st: State) {{ !({body}) }}")
                } else {
                    format!("!{c_pos}")
                };
                let t = self.emit_temporal_expr(then_br);
                let e = self.emit_temporal_expr(else_br);
                format!("({c_pos} ==> {t}) && ({c_neg} ==> {e})")
            }
            ExprKind::ConjList(cs) => {
                cs.iter().map(|c| self.emit_temporal_expr(c)).collect::<Vec<_>>().join(" && ")
            }
            ExprKind::DisjList(ds) => {
                ds.iter().map(|d| self.emit_temporal_expr(d)).collect::<Vec<_>>().join(" || ")
            }
            ExprKind::Infix(InfixOp::And, a, b) => {
                format!("{} && {}", self.emit_temporal_expr(a), self.emit_temporal_expr(b))
            }
            ExprKind::Infix(InfixOp::Or, a, b) => {
                format!("{} || {}", self.emit_temporal_expr(a), self.emit_temporal_expr(b))
            }
            ExprKind::Infix(InfixOp::Implies, a, b) => {
                format!("{} ==> {}", self.emit_temporal_expr(a), self.emit_temporal_expr(b))
            }
            _ => {
                let pred = self.emit_state_pred_arg(expr);
                format!("always({pred})")
            }
        }
    }

    fn emit_temporal_arg(&mut self, expr: &Expr) -> String {
        match &expr.kind {
            ExprKind::Prefix(PrefixOp::Always | PrefixOp::Eventually, _)
            | ExprKind::Infix(InfixOp::LeadsTo, _, _) => self.emit_temporal_expr(expr),
            _ => self.emit_state_pred_arg(expr),
        }
    }

    fn emit_state_pred_arg(&mut self, expr: &Expr) -> String {
        if let ExprKind::Ident(n) = &expr.kind
            && let Some(sig) = self.env.ops.get(n)
            && sig.uses_state
            && sig.params.is_empty()
            && !sig.is_temporal
            && let Some(sp) = self.op_names.get(n)
        {
            return format!("State::{sp}");
        }
        let scope = Scope::new(true);
        let body = self.emit_expr(expr, &scope, Some(&Ty::Bool));
        let replaced = body.replace("self.", "st.");
        format!("fn(st: State) {{ {replaced} }}")
    }

    fn emit_init_action(&mut self, def: &OpDef, out: &mut String) {
        out.push_str("    action init() -> State {\n");
        let scope = Scope::new(false);
        let body_str = self.emit_init_owned(&def.body, &scope);
        for line in body_str.lines() {
            out.push_str("        ");
            out.push_str(line);
            out.push('\n');
        }
        out.push_str("    }\n\n");
    }

    fn emit_init_owned(&mut self, expr: &Expr, outer_scope: &Scope) -> String {
        let mut scope = outer_scope.clone();
        let mut any_wrappers: Vec<String> = Vec::new();
        // Unwrap top-level existentials in `Init` (e.g. `Init == \E h \in NODE : ...`).
        let mut init_body: &Expr = expr;
        while let ExprKind::Quant { kind: QuantKind::Exists, bounds, body } = &init_body.kind {
            let bs = self.emit_binders_into(bounds, &scope.clone(), &mut scope);
            any_wrappers.push(bs);
            init_body = body;
        }
        // Recursively expand calls to `TypeOK`/`TypeInvariant` and helper `*Init` ops inside `Init`.
        let mut conjs: Vec<Expr> = Vec::new();
        self.expand_init_conjuncts_owned(init_body, &mut conjs);

        // If any conjunct is a disjunction (`Light_Unknown /\ light \in ... \/ ~Light_Unknown /\ light = "off"`)
        // that binds a state variable, split into `any { arm1, arm2 }`!
        if let Some(disj_idx) = conjs.iter().position(|c| {
            matches!(&c.kind, ExprKind::DisjList(_) | ExprKind::Infix(InfixOp::Or, _, _))
                && self.init_expr_binds_var(c)
        }) {
            let disj = conjs.remove(disj_idx);
            let arms: Vec<String> = split_disjuncts(&disj)
                .into_iter()
                .map(|arm| {
                    let mut arm_conjs = conjs.clone();
                    arm_conjs.push(arm.clone());
                    let combined = Expr::new(ExprKind::ConjList(arm_conjs), arm.span);
                    let body = self.emit_init_owned(&combined, &scope);
                    format!("{{\n{body}\n}}")
                })
                .collect();
            let inner = format!("any {{\n{}\n}}", arms.join(",\n"));
            return if any_wrappers.is_empty() {
                inner
            } else {
                format!("any {} {{\n{inner}\n}}", any_wrappers.join(", "))
            };
        }

        let mut assigns: BTreeMap<String, Expr> = BTreeMap::new();
        let mut choices: Vec<(String, Expr)> = Vec::new();
        let mut guards: Vec<Expr> = Vec::new();

        for c in conjs {
            match &c.kind {
                ExprKind::Infix(InfixOp::Eq, lhs, rhs) => {
                    if let ExprKind::Ident(v) = &lhs.kind
                        && self.var_set.contains(v.as_str())
                    {
                        assigns.insert(v.clone(), (**rhs).clone());
                        continue;
                    }
                    guards.push(c);
                }
                ExprKind::Infix(InfixOp::In, lhs, rhs) => {
                    if let ExprKind::Ident(v) = &lhs.kind
                        && self.var_set.contains(v.as_str())
                    {
                        choices.push((v.clone(), (**rhs).clone()));
                        continue;
                    }
                    guards.push(c);
                }
                ExprKind::Bool(true) if self.opts.optimize => {}
                _ => guards.push(c),
            }
        }

        let mut let_stmts = Vec::new();

        for (v, dom) in &choices {
            let sname = self.var_names[v].clone();
            let vty = self.env.vars.get(v).cloned();
            scope.locals.insert(v.clone(), sname.clone());
            if let Some(t) = vty.clone() {
                scope.local_tys.insert(v.clone(), t);
            }
            if let Some(set_expr) = self.try_set_expr_for_one_of(dom, &scope) {
                let_stmts.push(format!("let {sname} = one_of({set_expr});"));
            } else if let ExprKind::Ident(tn) = &dom.kind
                && let Some(ty) = self.env.set_def_types.get(tn)
                && ty.is_finite_type(self.env)
            {
                any_wrappers.push(format!("{sname}: {}", ty.render()));
            } else if matches!(dom.kind, ExprKind::RecordSet(_))
                && let Some(Ty::Struct(sn)) = &vty
            {
                let set_expr = self.set_expr_for_type(&Ty::Struct(sn.clone()));
                let_stmts.push(format!("let {sname} = one_of({set_expr});"));
            } else {
                let d_str = self.emit_set_value(dom, &scope);
                let_stmts.push(format!("let {sname} = one_of({d_str});"));
            }
        }

        let mut body_lines = Vec::new();
        body_lines.extend(let_stmts);

        let mut post_state_guards = Vec::new();
        for g in &guards {
            let mut ids = HashSet::new();
            free_idents(g, &mut ids);
            let calls_state_method = ids.iter().any(|id| {
                self.env
                    .ops
                    .get(id)
                    .is_some_and(|s| s.uses_state && !s.is_action && !s.is_temporal)
            });
            if calls_state_method {
                post_state_guards.push(g);
            } else {
                let gs = self.emit_expr(g, &scope, Some(&Ty::Bool));
                body_lines.push(format!("require {gs};"));
            }
        }

        let mut fields = Vec::new();
        for v in &self.module.variables {
            if let Some(sv) = self.split_vars.get(v) {
                for b in sv.tags.values() {
                    if b.struct_name.is_some() {
                        fields.push(format!("{}: {{}}", b.field_name));
                    } else {
                        fields.push(format!("{}: false", b.field_name));
                    }
                }
            } else {
                let sname = self.var_names[v].clone();
                if let Some(rhs) = assigns.get(v) {
                    let expected = self.env.vars.get(v);
                    let val = self.emit_expr(rhs, &scope, expected);
                    if val == sname {
                        fields.push(sname);
                    } else {
                        fields.push(format!("{sname}: {val}"));
                    }
                } else if choices.iter().any(|(cv, _)| cv == v) {
                    fields.push(sname);
                } else {
                    let ty = self.env.vars.get(v).cloned().unwrap_or(Ty::Int);
                    fields.push(format!("{sname}: /* TODO: init {} */", ty.render()));
                }
            }
        }
        if post_state_guards.is_empty() {
            body_lines.push(format!("State {{ {} }}", fields.join(", ")));
        } else {
            body_lines.push(format!("let init_state = State {{ {} }};", fields.join(", ")));
            let post_scope = Scope::new(true);
            for g in post_state_guards {
                let gs =
                    self.emit_expr(g, &post_scope, Some(&Ty::Bool)).replace("self.", "init_state.");
                body_lines.push(format!("require {gs};"));
            }
            body_lines.push("init_state".to_string());
        }

        let joined = body_lines.join("\n");
        if any_wrappers.is_empty() {
            joined
        } else {
            format!("any {} {{\n{joined}\n}}", any_wrappers.join(", "))
        }
    }

    fn expand_init_conjuncts_owned(&self, expr: &Expr, out: &mut Vec<Expr>) {
        for c in split_conjuncts(expr) {
            if let ExprKind::Ident(n) = &c.kind
                && (is_type_invariant_name(n) || n.ends_with("_Init") || n.ends_with("Init"))
                && let Some(&tdef) = self.defs.get(n.as_str())
                && tdef.params.is_empty()
            {
                self.expand_init_conjuncts_owned(&tdef.body, out);
            } else {
                out.push(c.clone());
            }
        }
    }

    fn init_expr_binds_var(&self, expr: &Expr) -> bool {
        match &expr.kind {
            ExprKind::Infix(InfixOp::Eq | InfixOp::In, lhs, _) => {
                matches!(&lhs.kind, ExprKind::Ident(v) if self.var_set.contains(v.as_str()))
            }
            ExprKind::ConjList(xs) | ExprKind::DisjList(xs) => {
                xs.iter().any(|x| self.init_expr_binds_var(x))
            }
            ExprKind::Infix(InfixOp::And | InfixOp::Or, a, b) => {
                self.init_expr_binds_var(a) || self.init_expr_binds_var(b)
            }
            _ => false,
        }
    }

    fn try_set_expr_for_one_of(&mut self, dom: &Expr, scope: &Scope) -> Option<String> {
        match &dom.kind {
            ExprKind::FuncSet { domain, codomain } => {
                let d = self.emit_set_value(domain, scope);
                let c = self.emit_set_value(codomain, scope);
                Some(format!("maps({d}, {c})"))
            }
            ExprKind::Infix(InfixOp::Range, _, _) => Some(self.emit_expr(dom, scope, None)),
            ExprKind::Ident(n) => {
                if let Some(Ty::Alias(a)) = self.env.set_def_types.get(n)
                    && let Some(Ty::Range { lo, hi, inclusive }) = self.env.aliases.get(a)
                {
                    return Some(if *inclusive {
                        format!("{lo}..={hi}")
                    } else {
                        format!("{lo}..{hi}")
                    });
                }
                None
            }
            _ => None,
        }
    }

    fn emit_action(&mut self, def: &OpDef, sig: &crate::infer::OpSig, out: &mut String) {
        let fname = self.op_names[&def.name].clone();
        let mut scope = Scope::new(true);
        let mut params = vec!["self".to_string()];
        for (pname, pty) in &sig.params {
            let sp = to_snake(pname);
            scope.locals.insert(pname.clone(), sp.clone());
            scope.local_tys.insert(pname.clone(), pty.clone());
            params.push(format!("{sp}: {}", pty.render()));
        }

        let body = self.emit_action_expr(&def.body, &scope);
        out.push_str(&format!(
            "    action {fname}({}) -> State {{\n        {body}\n    }}\n\n",
            params.join(", ")
        ));
    }

    fn emit_action_expr(&mut self, expr: &Expr, scope: &Scope) -> String {
        // Disjunction of actions -> `any { ... }` (wrap multi-statement arms in `{ ... }`).
        if is_action_disjunction(expr, self.env) {
            let arms: Vec<String> = split_disjuncts(expr)
                .into_iter()
                .map(|a| {
                    let s = self.emit_action_expr(a, scope);
                    if s.contains(';')
                        && !s.starts_with('{')
                        && !s.starts_with("any ")
                        && !s.starts_with("if ")
                    {
                        format!("{{ {s} }}")
                    } else {
                        s
                    }
                })
                .collect();
            return format!("any {{ {} }}", arms.join(", "));
        }

        // Existential wrapping an action -> `any x in S { ... }`
        if let ExprKind::Quant { kind: QuantKind::Exists, bounds, body } = &expr.kind
            && is_action_expr(body, self.env)
        {
            return self.emit_exists_action(bounds, body, &[], scope);
        }

        // Direct call to another action (`TMCommit`, `RMPrepare(rm)`).
        if let ExprKind::Ident(n) = &expr.kind
            && let Some(sig) = self.env.ops.get(n)
            && sig.is_action
            && !self.inline_subactions.contains(n)
            && let Some(sp) = self.op_names.get(n)
        {
            return format!("self.{sp}()");
        }
        if let ExprKind::Apply { callee, args } = &expr.kind
            && let ExprKind::Ident(n) = &callee.kind
            && let Some(sig) = self.env.ops.get(n)
            && sig.is_action
            && !self.inline_subactions.contains(n)
            && let Some(sp) = self.op_names.get(n).cloned()
        {
            let a_strs: Vec<String> = args
                .iter()
                .enumerate()
                .map(|(i, a)| {
                    let exp = sig.params.get(i).map(|(_, t)| t);
                    self.emit_expr(a, scope, exp)
                })
                .collect();
            return format!("self.{sp}({})", a_strs.join(", "));
        }

        // `LET x == e IN ActionBody`
        if let ExprKind::Let { defs, body } = &expr.kind {
            let mut inner = scope.clone();
            let mut stmts = Vec::new();
            for ld in defs {
                if ld.params.is_empty() {
                    let sp = to_snake(&ld.name);
                    let val = self.emit_expr(&ld.body, &inner, None);
                    if let Some(lt) = self.guess_expr_ty(&ld.body, &inner) {
                        inner.local_tys.insert(ld.name.clone(), lt);
                    }
                    inner.locals.insert(ld.name.clone(), sp.clone());
                    stmts.push(format!("let {sp} = {val};"));
                }
            }
            let tail = self.emit_action_expr(body, &inner);
            stmts.push(tail);
            return stmts.join("\n        ");
        }

        // `IF cond THEN Act1 ELSE Act2`
        if let ExprKind::If { cond, then_br, else_br } = &expr.kind {
            let c = self.emit_expr(cond, scope, Some(&Ty::Bool));
            let t = self.emit_action_expr(then_br, scope);
            let e = self.emit_action_expr(else_br, scope);
            return format!("if {c} {{ {t} }} else {{ {e} }}");
        }

        // `CASE g1 -> Act1 [] g2 -> Act2 [] OTHER -> Act3`
        if let ExprKind::Case { arms, other } = &expr.kind {
            let mut out = String::new();
            for (i, (g, act)) in arms.iter().enumerate() {
                let gs = self.emit_expr(g, scope, Some(&Ty::Bool));
                let acts = self.emit_action_expr(act, scope);
                if i == 0 {
                    out.push_str(&format!("if {gs} {{ {acts} }}"));
                } else {
                    out.push_str(&format!(" else if {gs} {{ {acts} }}"));
                }
            }
            if let Some(o) = other {
                let os = self.emit_action_expr(o, scope);
                out.push_str(&format!(" else {{ {os} }}"));
            } else {
                out.push_str(" else { require false; self }");
            }
            return out;
        }

        // General conjunction of guards, existential action conjuncts, inline sub-actions,
        // primed assignments, and UNCHANGED.
        self.emit_action_conjunction(expr, scope)
    }

    fn emit_exists_action(
        &mut self,
        bounds: &[QuantBound],
        body: &Expr,
        extra_conjs: &[Expr],
        scope: &Scope,
    ) -> String {
        let mut inner = scope.clone();

        // Check for tagged-set splitting on `\E m \in msgs : m.type = "1a" /\ ...`!
        if bounds.len() == 1
            && bounds[0].pats.len() == 1
            && let BoundPat::Ident(mvar) = &bounds[0].pats[0]
            && let ExprKind::Ident(set_var) = &bounds[0].domain.kind
            && let Some(sv) = self.split_vars.get(set_var).cloned()
            && let Some((tag, rest_conjs)) = extract_tag_guard(body, mvar, &sv.tag_field)
            && let Some(bucket) = sv.tags.get(&tag)
        {
            let sm = to_snake(mvar);
            inner.locals.insert(mvar.clone(), sm.clone());
            let mut all_conjs: Vec<Expr> = rest_conjs.into_iter().cloned().collect();
            all_conjs.extend(extra_conjs.iter().cloned());
            let combined = Expr::new(ExprKind::ConjList(all_conjs), body.span);
            if let Some(sname) = &bucket.struct_name {
                inner.local_tys.insert(mvar.clone(), Ty::Struct(sname.clone()));
                let inner_body = self.emit_action_expr(&combined, &inner);
                return format!("any {sm} in self.{} {{ {inner_body} }}", bucket.field_name);
            } else {
                let inner_body = self.emit_action_expr(&combined, &inner);
                return format!("require self.{}; {inner_body}", bucket.field_name);
            }
        }

        // Check for non-split tagged enum destructuring: `any m in self.msgs { require let M1a { .. } = m; ... }`
        let mut destructure_stmt = None;
        let mut body_to_emit = body.clone();
        if bounds.len() == 1
            && bounds[0].pats.len() == 1
            && let BoundPat::Ident(mvar) = &bounds[0].pats[0]
            && let ExprKind::Ident(set_var) = &bounds[0].domain.kind
            && let Some(Ty::Set(elem_ty)) = self.env.vars.get(set_var)
            && let Ty::TaggedEnum(ename) = elem_ty.as_ref()
            && let Some(te) = self.env.tagged_enums.get(ename)
            && let Some((tag, rest_conjs)) = extract_tag_guard(body, mvar, &te.tag_field)
            && let Some(variant) = te.variants.iter().find(|v| v.tla_tag == tag)
        {
            let sm = to_snake(mvar);
            let ctor = self.env.format_ctor(ename, &variant.ctor_name);
            if variant.fields.is_empty() {
                destructure_stmt = Some(format!("require {sm} == {ctor};"));
            } else {
                let mut field_map = HashMap::new();
                let mut fnames = Vec::new();
                for (f, fty) in &variant.fields {
                    let lf = format!("{sm}_{}", to_snake(f));
                    fnames.push(format!("{}: {lf}", to_snake(f)));
                    field_map.insert(f.clone(), lf.clone());
                    inner.local_tys.insert(lf, fty.clone());
                }
                inner.destructured_fields.insert(mvar.clone(), field_map);
                destructure_stmt =
                    Some(format!("require let {ctor} {{ {} }} = {sm};", fnames.join(", ")));
            }
            body_to_emit =
                Expr::new(ExprKind::ConjList(rest_conjs.into_iter().cloned().collect()), body.span);
        }

        // Bind quantifier variables into `inner`.
        let bs = self.emit_binders_into(bounds, scope, &mut inner);
        let combined = if extra_conjs.is_empty() {
            body_to_emit
        } else {
            let mut xs = vec![body_to_emit];
            xs.extend(extra_conjs.iter().cloned());
            Expr::new(ExprKind::ConjList(xs), body.span)
        };
        let rendered_body = self.emit_action_expr(&combined, &inner);
        if let Some(ds) = destructure_stmt {
            format!("any {bs} {{ {ds} {rendered_body} }}")
        } else {
            format!("any {bs} {{ {rendered_body} }}")
        }
    }

    fn emit_action_conjunction(&mut self, expr: &Expr, scope: &Scope) -> String {
        // Expand inline sub-actions (like `Send(m)`) and flatten conjuncts.
        let mut flat = Vec::new();
        self.flatten_action_conjuncts(expr, &mut flat);

        // If a multi-conjunct action contains calls to another action (like `CounterAction(p) /\ has_visited' = ...`
        // in `Prisoner` or `MoveCat /\ ...` in `Cat`), inline those called actions so their updates merge cleanly!
        if flat.len() >= 2 {
            let mut expanded = Vec::new();
            let mut did_inline = false;
            for c in &flat {
                if let ExprKind::Ident(n) = &c.kind
                    && self.env.ops.get(n).is_some_and(|s| s.is_action)
                    && let Some(&def) = self.defs.get(n.as_str())
                    && def.params.is_empty()
                {
                    self.flatten_action_conjuncts(&def.body, &mut expanded);
                    did_inline = true;
                    continue;
                }
                if let ExprKind::Apply { callee, args } = &c.kind
                    && let ExprKind::Ident(n) = &callee.kind
                    && self.env.ops.get(n).is_some_and(|s| s.is_action)
                    && let Some(&def) = self.defs.get(n.as_str())
                    && def.params.len() == args.len()
                {
                    let bindings: HashMap<String, Expr> = def
                        .params
                        .iter()
                        .zip(args.iter())
                        .map(|(p, a)| (p.name.clone(), a.clone()))
                        .collect();
                    let inlined = subst_expr(&def.body, &bindings);
                    self.flatten_action_conjuncts(&inlined, &mut expanded);
                    did_inline = true;
                    continue;
                }
                expanded.push(c.clone());
            }
            if did_inline {
                flat = expanded;
            }
        }

        // If one of the conjuncts is an action-carrying `\E x \in S : Body`, hoist all pure
        // guards that don't mention `x` BEFORE `any`, and push remaining primed assignments inside!
        if let Some(ex_idx) = flat.iter().position(|e| {
            matches!(
                &e.kind,
                ExprKind::Quant {
                    kind: QuantKind::Exists,
                    body,
                    ..
                } if is_action_expr(body, self.env)
            )
        }) {
            let ex = flat.remove(ex_idx);
            let ExprKind::Quant { bounds, body, .. } = ex.kind else { unreachable!() };
            let mut bound_names = HashSet::new();
            for b in &bounds {
                for p in &b.pats {
                    for n in p.names() {
                        bound_names.insert(n.to_string());
                    }
                }
            }
            let mut hoisted_guards = Vec::new();
            let mut inner_conjs = Vec::new();
            for c in flat {
                if !is_action_expr(&c, self.env) {
                    let mut frees = HashSet::new();
                    free_idents(&c, &mut frees);
                    if self.opts.optimize && frees.is_disjoint(&bound_names) {
                        hoisted_guards.push(c);
                        continue;
                    }
                }
                inner_conjs.push(c);
            }
            let mut stmts = Vec::new();
            for g in &hoisted_guards {
                if self.opts.optimize && matches!(g.kind, ExprKind::Bool(true)) {
                    continue;
                }
                let gs = self.emit_expr(g, scope, Some(&Ty::Bool));
                stmts.push(format!("require {gs};"));
            }
            let ex_str = self.emit_exists_action(&bounds, &body, &inner_conjs, scope);
            stmts.push(ex_str);
            return stmts.join("\n        ");
        }

        // If one of the conjuncts is an action-carrying disjunction `(arm1 \/ arm2)` (common in
        // PlusCal translations like Bakery), emit pure guards first and push remaining conjuncts
        // into each arm of `any { ... }`!
        if let Some(disj_idx) = flat.iter().position(|e| is_action_disjunction(e, self.env)) {
            let disj = flat.remove(disj_idx);
            let mut hoisted = Vec::new();
            let mut rest = Vec::new();
            for c in flat {
                if !is_action_expr(&c, self.env) {
                    hoisted.push(c);
                } else {
                    rest.push(c);
                }
            }
            let mut stmts = Vec::new();
            for g in &hoisted {
                if self.opts.optimize && matches!(g.kind, ExprKind::Bool(true)) {
                    continue;
                }
                let gs = self.emit_expr(g, scope, Some(&Ty::Bool));
                stmts.push(format!("require {gs};"));
            }
            let arms: Vec<String> = split_disjuncts(&disj)
                .into_iter()
                .map(|arm| {
                    let combined = if rest.is_empty() {
                        arm.clone()
                    } else {
                        let mut xs = vec![arm.clone()];
                        xs.extend(rest.iter().cloned());
                        Expr::new(ExprKind::ConjList(xs), arm.span)
                    };
                    let s = self.emit_action_expr(&combined, scope);
                    if s.contains(';')
                        && !s.starts_with('{')
                        && !s.starts_with("any ")
                        && !s.starts_with("if ")
                    {
                        format!("{{ {s} }}")
                    } else {
                        s
                    }
                })
                .collect();
            stmts.push(format!("any {{ {} }}", arms.join(", ")));
            return stmts.join("\n        ");
        }

        // If one of the conjuncts is an action-carrying `IF cond THEN Act1 ELSE Act2`, emit pure
        // guards first and push remaining conjuncts into both branches!
        if let Some(if_idx) = flat.iter().position(|e| {
            matches!(&e.kind, ExprKind::If { then_br, else_br, .. } if is_action_expr(then_br, self.env) || is_action_expr(else_br, self.env))
        }) {
            let if_e = flat.remove(if_idx);
            let ExprKind::If { cond, then_br, else_br } = if_e.kind else {
                unreachable!()
            };
            let mut hoisted = Vec::new();
            let mut rest = Vec::new();
            for c in flat {
                if !is_action_expr(&c, self.env) {
                    hoisted.push(c);
                } else {
                    rest.push(c);
                }
            }
            let mut stmts = Vec::new();
            for g in &hoisted {
                if self.opts.optimize && matches!(g.kind, ExprKind::Bool(true)) {
                    continue;
                }
                let gs = self.emit_expr(g, scope, Some(&Ty::Bool));
                stmts.push(format!("require {gs};"));
            }
            let c_str = self.emit_expr(&cond, scope, Some(&Ty::Bool));
            let then_comb = if rest.is_empty() {
                *then_br
            } else {
                let mut xs = vec![*then_br];
                xs.extend(rest.iter().cloned());
                Expr::new(ExprKind::ConjList(xs), if_e.span)
            };
            let else_comb = if rest.is_empty() {
                *else_br
            } else {
                let mut xs = vec![*else_br];
                xs.extend(rest.iter().cloned());
                Expr::new(ExprKind::ConjList(xs), if_e.span)
            };
            let t_str = self.emit_action_expr(&then_comb, scope);
            let e_str = self.emit_action_expr(&else_comb, scope);
            stmts.push(format!("if {c_str} {{ {t_str} }} else {{ {e_str} }}"));
            return stmts.join("\n        ");
        }

        // If one of the conjuncts is an action-carrying `CASE g1 -> Act1 [] g2 -> Act2`, emit pure
        // guards first and push remaining conjuncts into each arm!
        if let Some(case_idx) = flat.iter().position(|e| {
            matches!(&e.kind, ExprKind::Case { arms, other }
                if arms.iter().any(|(_, a)| is_action_expr(a, self.env))
                    || other.as_deref().is_some_and(|o| is_action_expr(o, self.env)))
        }) {
            let case_e = flat.remove(case_idx);
            let ExprKind::Case { arms, other } = case_e.kind else { unreachable!() };
            let mut hoisted = Vec::new();
            let mut rest = Vec::new();
            for c in flat {
                if !is_action_expr(&c, self.env) {
                    hoisted.push(c);
                } else {
                    rest.push(c);
                }
            }
            let mut stmts = Vec::new();
            for g in &hoisted {
                if self.opts.optimize && matches!(g.kind, ExprKind::Bool(true)) {
                    continue;
                }
                let gs = self.emit_expr(g, scope, Some(&Ty::Bool));
                stmts.push(format!("require {gs};"));
            }
            let mut out = String::new();
            for (i, (g, act)) in arms.into_iter().enumerate() {
                let gs = self.emit_expr(&g, scope, Some(&Ty::Bool));
                let comb = if rest.is_empty() {
                    act
                } else {
                    let mut xs = vec![act];
                    xs.extend(rest.iter().cloned());
                    Expr::new(ExprKind::ConjList(xs), case_e.span)
                };
                let acts = self.emit_action_expr(&comb, scope);
                if i == 0 {
                    out.push_str(&format!("if {gs} {{ {acts} }}"));
                } else {
                    out.push_str(&format!(" else if {gs} {{ {acts} }}"));
                }
            }
            if let Some(o) = other {
                let comb = if rest.is_empty() {
                    *o
                } else {
                    let mut xs = vec![*o];
                    xs.extend(rest.iter().cloned());
                    Expr::new(ExprKind::ConjList(xs), case_e.span)
                };
                let os = self.emit_action_expr(&comb, scope);
                out.push_str(&format!(" else {{ {os} }}"));
            } else {
                out.push_str(" else { require false; self }");
            }
            stmts.push(out);
            return stmts.join("\n        ");
        }

        // If one of the conjuncts is an action-carrying `LET`, hoist pure guards first (so
        // `waiting /= <<>>` runs before `let pair = Head(waiting)`!) and push the rest inside it.
        if let Some(let_idx) = flat.iter().position(|e| matches!(&e.kind, ExprKind::Let { .. })) {
            let le = flat.remove(let_idx);
            let ExprKind::Let { defs, body } = le.kind else { unreachable!() };
            let mut hoisted = Vec::new();
            let mut rest = Vec::new();
            for c in flat {
                if !is_action_expr(&c, self.env) {
                    hoisted.push(c);
                } else {
                    rest.push(c);
                }
            }
            let mut inner = scope.clone();
            let mut stmts = Vec::new();
            for g in &hoisted {
                if self.opts.optimize && matches!(g.kind, ExprKind::Bool(true)) {
                    continue;
                }
                let gs = self.emit_expr(g, scope, Some(&Ty::Bool));
                stmts.push(format!("require {gs};"));
            }
            for ld in &defs {
                if ld.params.is_empty() {
                    let sp = to_snake(&ld.name);
                    let val = self.emit_expr(&ld.body, &inner, None);
                    if let Some(lt) = self.guess_expr_ty(&ld.body, &inner) {
                        inner.local_tys.insert(ld.name.clone(), lt);
                    }
                    inner.locals.insert(ld.name.clone(), sp.clone());
                    stmts.push(format!("let {sp} = {val};"));
                }
            }
            if rest.is_empty() {
                stmts.push(self.emit_action_expr(&body, &inner));
            } else {
                let mut remaining = vec![*body];
                remaining.extend(rest);
                let combined = Expr::new(ExprKind::ConjList(remaining), expr.span);
                stmts.push(self.emit_action_conjunction(&combined, &inner));
            }
            return stmts.join("\n        ");
        }

        // Partition into guards, primed assignments (`x' = e`), primed choices (`x' \in S`),
        // and unchanged vars.
        let mut guards: Vec<Expr> = Vec::new();
        let mut primed_assigns: Vec<(String, Expr)> = Vec::new();
        let mut primed_choices: Vec<(String, Expr)> = Vec::new();
        let mut unchanged: HashSet<String> = HashSet::new();

        for c in flat {
            match &c.kind {
                ExprKind::Bool(true) if self.opts.optimize => {}
                ExprKind::Prefix(PrefixOp::Unchanged, inner) => {
                    collect_unchanged_vars(inner, &self.var_set, &mut unchanged);
                }
                ExprKind::Infix(InfixOp::Eq, lhs, rhs) => {
                    if let ExprKind::Postfix(PostfixOp::Prime, var_e) = &lhs.kind
                        && let ExprKind::Ident(v) = &var_e.kind
                        && self.var_set.contains(v.as_str())
                    {
                        // Identity elision: `turn' = turn` -> UNCHANGED!
                        if self.opts.optimize && matches!(&rhs.kind, ExprKind::Ident(rv) if rv == v)
                        {
                            unchanged.insert(v.clone());
                            continue;
                        }
                        primed_assigns.push((v.clone(), (**rhs).clone()));
                        continue;
                    }
                    guards.push(c);
                }
                ExprKind::Infix(InfixOp::In, lhs, rhs) => {
                    if let ExprKind::Postfix(PostfixOp::Prime, var_e) = &lhs.kind
                        && let ExprKind::Ident(v) = &var_e.kind
                        && self.var_set.contains(v.as_str())
                    {
                        primed_choices.push((v.clone(), (**rhs).clone()));
                        continue;
                    }
                    guards.push(c);
                }
                _ => guards.push(c),
            }
        }

        let mut stmts: Vec<String> = Vec::new();
        let mut local_scope = scope.clone();

        // Any variable listed in `UNCHANGED` keeps its pre-state value `self.<var>` if referenced
        // as `v'` by another assignment in the same step (e.g. `Prisoner`'s `announced' = (count' >= ...)`).
        for uv in &unchanged {
            if let Some(sname) = self.var_names.get(uv) {
                local_scope.primed_locals.insert(uv.clone(), format!("self.{sname}"));
            }
        }

        // Partition guards into pure pre-state guards vs guards that reference primed vars
        // (like Bakery's `~flag[nxt'[p]]`).
        let mut pre_guards = Vec::new();
        let mut post_guards = Vec::new();
        let mut needed_as_let: HashSet<String> = HashSet::new();
        for g in &guards {
            let mut prefs = HashSet::new();
            primed_refs(g, &mut prefs);
            if prefs.is_empty() {
                pre_guards.push(g);
            } else {
                needed_as_let.extend(prefs);
                post_guards.push(g);
            }
        }

        // Emit pure pre-state guards first.
        for g in pre_guards {
            let gs = self.emit_expr(g, &local_scope, Some(&Ty::Bool));
            stmts.push(format!("require {gs};"));
        }

        // Emit nondeterministic primed choices (`x' \in S`).
        let mut field_updates: Vec<(String, String)> = Vec::new();
        for (v, dom) in &primed_choices {
            let next_local = format!("{}_next", self.var_names[v]);
            let dom_s = self.emit_set_value(dom, &local_scope);
            stmts.push(format!("let {next_local} = one_of({dom_s});"));
            local_scope.primed_locals.insert(v.clone(), next_local.clone());
            field_updates.push((self.var_names[v].clone(), next_local));
        }

        // Topological sort of primed assignments (handles `DieHard`'s `small' = small - (big' - big)`!).
        let ordered = topo_sort_primed_assigns(&primed_assigns);
        for (_, rhs) in &ordered {
            primed_refs(rhs, &mut needed_as_let);
        }

        for (v, rhs) in ordered {
            // Handle tag-set split variable assignment: `msgs' = msgs \cup {[type |-> "1a", ...]}`
            if let Some(sv) = self.split_vars.get(&v).cloned()
                && let Some((bucket_field, val_expr)) =
                    self.try_emit_split_insert(&sv, &rhs, &local_scope)
            {
                field_updates.push((bucket_field, val_expr));
                continue;
            }
            let expected = self.env.vars.get(&v);
            let val = self.emit_expr(&rhs, &local_scope, expected);
            if needed_as_let.contains(&v) {
                let next_local = format!("{}_next", self.var_names[&v]);
                stmts.push(format!("let {next_local} = {val};"));
                local_scope.primed_locals.insert(v.clone(), next_local.clone());
                field_updates.push((self.var_names[&v].clone(), next_local));
            } else {
                field_updates.push((self.var_names[&v].clone(), val));
            }
        }

        // Emit post-assignment guards referencing primed variables (`!self.flag[nxt_next[p]]`).
        for g in post_guards {
            let gs = self.emit_expr(g, &local_scope, Some(&Ty::Bool));
            stmts.push(format!("require {gs};"));
        }

        let state_expr = if field_updates.is_empty() {
            "self".to_string()
        } else {
            let parts: Vec<String> = field_updates
                .into_iter()
                .map(|(f, val)| if f == val { f } else { format!("{f}: {val}") })
                .collect();
            format!("Self {{ ..self, {} }}", parts.join(", "))
        };
        stmts.push(state_expr);
        stmts.join("\n        ")
    }

    fn try_emit_split_insert(
        &mut self,
        sv: &SplitTagVar,
        rhs: &Expr,
        scope: &Scope,
    ) -> Option<(String, String)> {
        // Match `msgs \cup { [type |-> "1a", ...] }`
        let ExprKind::Infix(InfixOp::Cup, lhs, set_rhs) = &rhs.kind else {
            return None;
        };
        let (base, elem_set) = match (&lhs.kind, &set_rhs.kind) {
            (ExprKind::Ident(n), ExprKind::SetLit(xs)) if n == &sv.tla_var && xs.len() == 1 => {
                (n, &xs[0])
            }
            (ExprKind::SetLit(xs), ExprKind::Ident(n)) if n == &sv.tla_var && xs.len() == 1 => {
                (n, &xs[0])
            }
            _ => return None,
        };
        let _ = base;
        let ExprKind::RecordLit(fields) = &elem_set.kind else {
            return None;
        };
        let (_, tag_expr) = fields.iter().find(|(k, _)| k == &sv.tag_field)?;
        let ExprKind::Str(tag) = &tag_expr.kind else {
            return None;
        };
        let bucket = sv.tags.get(tag)?;
        if let Some(sname) = &bucket.struct_name {
            let mut fstrs = Vec::new();
            for (bf, bty) in &bucket.fields {
                if let Some((_, fval)) = fields.iter().find(|(k, _)| k == bf) {
                    let sp_f = to_snake(bf);
                    let v = self.emit_expr(fval, scope, Some(bty));
                    if v == sp_f {
                        fstrs.push(sp_f);
                    } else {
                        fstrs.push(format!("{sp_f}: {v}"));
                    }
                }
            }
            let lit = format!("{sname} {{ {} }}", fstrs.join(", "));
            Some((bucket.field_name.clone(), format!("self.{} | {{{lit}}}", bucket.field_name)))
        } else {
            Some((bucket.field_name.clone(), "true".to_string()))
        }
    }

    fn flatten_action_conjuncts(&self, expr: &Expr, out: &mut Vec<Expr>) {
        for c in split_conjuncts(expr) {
            // Inline zero-arg partial sub-actions like `InChan_Rcv` / `OutChan_Rcv`!
            if let ExprKind::Ident(n) = &c.kind
                && self.inline_subactions.contains(n)
                && let Some(&def) = self.defs.get(n.as_str())
                && def.params.is_empty()
            {
                self.flatten_action_conjuncts(&def.body, out);
                continue;
            }
            // Inline parameterized sub-actions like `Send(m) == msgs' = msgs \cup {m}`!
            if let ExprKind::Apply { callee, args } = &c.kind
                && let ExprKind::Ident(n) = &callee.kind
                && self.inline_subactions.contains(n)
                && let Some(&def) = self.defs.get(n.as_str())
            {
                let bindings: HashMap<String, Expr> = def
                    .params
                    .iter()
                    .zip(args.iter())
                    .map(|(p, a)| (p.name.clone(), a.clone()))
                    .collect();
                let inlined = subst_expr(&def.body, &bindings);
                self.flatten_action_conjuncts(&inlined, out);
                continue;
            }
            out.push(c.clone());
        }
    }

    fn emit_expr(&mut self, expr: &Expr, scope: &Scope, expected: Option<&Ty>) -> String {
        let raw = self.emit_expr_inner(expr, scope, expected);
        // Auto-wrap plain value into `Some(v)` when expected type is `Option<T>` and expr isn't
        // already `None` or an `Option<T>` variable!
        if let Some(Ty::Option(_)) = expected {
            let already_option = matches!(&expr.kind, ExprKind::Ident(n) if self.env.sentinels.contains_key(n))
                || matches!(&expr.kind, ExprKind::Ident(n) if matches!(scope.local_tys.get(n), Some(Ty::Option(_))))
                || matches!(&expr.kind, ExprKind::Ident(n) if matches!(self.env.vars.get(n), Some(Ty::Option(_))))
                || matches!(&expr.kind, ExprKind::FuncApply { base, .. } if self.is_option_valued_map(base, scope))
                || matches!(&expr.kind, ExprKind::FieldAccess(base, f) if self.is_option_field(base, f, scope))
                || raw == "None"
                || raw.starts_with("Some(");
            if !already_option {
                return format!("Some({raw})");
            }
        }
        raw
    }

    fn is_option_valued_map(&self, base: &Expr, scope: &Scope) -> bool {
        if let ExprKind::Ident(n) = &base.kind
            && let Some(Ty::Map(_, v)) = scope.local_tys.get(n).or_else(|| self.env.vars.get(n))
        {
            return matches!(v.as_ref(), Ty::Option(_));
        }
        false
    }

    fn is_option_field(&self, base: &Expr, field: &str, scope: &Scope) -> bool {
        if let ExprKind::Ident(n) = &base.kind
            && let Some(Ty::Struct(sn)) = scope.local_tys.get(n)
        {
            if let Some(sd) = self.env.structs.get(sn)
                && let Some((_, ft)) = sd.fields.iter().find(|(k, _)| k == field)
            {
                return matches!(ft, Ty::Option(_));
            }
            for sv in self.split_vars.values() {
                for b in sv.tags.values() {
                    if b.struct_name.as_deref() == Some(sn.as_str())
                        && let Some((_, ft)) = b.fields.iter().find(|(k, _)| k == field)
                    {
                        return matches!(ft, Ty::Option(_));
                    }
                }
            }
        }
        false
    }

    fn emit_expr_inner(&mut self, expr: &Expr, scope: &Scope, expected: Option<&Ty>) -> String {
        match &expr.kind {
            ExprKind::Bool(b) => b.to_string(),
            ExprKind::Int(n) => n.to_string(),
            ExprKind::Str(s) => {
                if let Some((ename, vname)) = self.env.resolve_enum_lit(s, expected) {
                    self.env.format_ctor(&ename, &vname)
                } else {
                    format!("{s:?}")
                }
            }
            ExprKind::BoolSet => "{true, false}".into(),
            ExprKind::NatSet => {
                if let Some(ref ov) = self.env.nat_override {
                    self.set_expr_for_type(ov)
                } else {
                    "/* TODO(migrate): Nat */ 0..=10".into()
                }
            }
            ExprKind::PrevFuncVal => {
                scope.at_expr.clone().unwrap_or_else(|| "/* TODO: @ */".into())
            }
            ExprKind::Ident(name) => self.emit_ident(name, scope),
            ExprKind::Postfix(PostfixOp::Prime, inner) => {
                if let ExprKind::Ident(v) = &inner.kind
                    && let Some(pl) = scope.primed_locals.get(v)
                {
                    return pl.clone();
                }
                if scope.in_step_prop {
                    let s = self.emit_expr(inner, scope, expected);
                    return s.replace("self.", "next.");
                }
                format!("/* TODO: prime {} */ false", self.emit_expr(inner, scope, None))
            }
            ExprKind::Prefix(op, rhs) => match op {
                PrefixOp::Not => {
                    // `~ (x \in s)` -> `!(x in s)`
                    let inner = self.emit_expr(rhs, scope, Some(&Ty::Bool));
                    if needs_unary_parens(rhs) {
                        format!("!({inner})")
                    } else {
                        format!("!{inner}")
                    }
                }
                PrefixOp::Neg => format!("-{}", self.emit_expr(rhs, scope, Some(&Ty::Int))),
                PrefixOp::Domain => {
                    let s = self.emit_expr(rhs, scope, None);
                    if matches!(self.guess_expr_ty(rhs, scope), Some(Ty::Seq(_))) {
                        format!("1..={}.len()", wrap_recv(&s, rhs))
                    } else {
                        format!("{}.keys()", wrap_recv(&s, rhs))
                    }
                }
                PrefixOp::Powerset => {
                    let s = self.emit_set_value(rhs, scope);
                    format!("{}.subsets()", wrap_recv(&s, rhs))
                }
                PrefixOp::Union => {
                    let s = self.emit_expr(rhs, scope, None);
                    format!("{}.flatten()", wrap_recv(&s, rhs))
                }
                PrefixOp::Enabled => {
                    let act = self.emit_action_expr(rhs, scope);
                    format!("enabled({act})")
                }
                PrefixOp::Unchanged => "true /* UNCHANGED */".into(),
                PrefixOp::Always | PrefixOp::Eventually => self.emit_temporal_expr(expr),
            },
            ExprKind::ConjList(xs) => {
                let parts: Vec<String> = xs
                    .iter()
                    .filter(|x| !(self.opts.optimize && matches!(x.kind, ExprKind::Bool(true))))
                    .map(|x| {
                        let s = self.emit_expr(x, scope, Some(&Ty::Bool));
                        if matches!(
                            x.kind,
                            ExprKind::DisjList(_)
                                | ExprKind::Infix(
                                    InfixOp::Or | InfixOp::Implies | InfixOp::Iff,
                                    _,
                                    _
                                )
                        ) {
                            format!("({s})")
                        } else {
                            s
                        }
                    })
                    .collect();
                if parts.is_empty() { "true".into() } else { parts.join(" && ") }
            }
            ExprKind::DisjList(xs) => {
                let parts: Vec<String> = xs
                    .iter()
                    .map(|x| {
                        let s = self.emit_expr(x, scope, Some(&Ty::Bool));
                        if matches!(x.kind, ExprKind::Infix(InfixOp::Implies | InfixOp::Iff, _, _))
                        {
                            format!("({s})")
                        } else {
                            s
                        }
                    })
                    .collect();
                parts.join(" || ")
            }
            ExprKind::Infix(op, lhs, rhs) => self.emit_infix(op, lhs, rhs, scope, expected),
            ExprKind::Apply { callee, args } => self.emit_apply(callee, args, scope),
            ExprKind::Quant { kind, bounds, body } => self.emit_quant(*kind, bounds, body, scope),
            ExprKind::Choose { pat, domain, body } => {
                let mut inner = scope.clone();
                let dom_str = domain
                    .as_deref()
                    .map(|d| self.emit_set_value(d, scope))
                    .unwrap_or_else(|| "/* TODO: choose domain */ {}".into());
                let p_str = bind_pat_into(pat, &mut inner);
                let b_str = self.emit_expr(body, &inner, Some(&Ty::Bool));
                format!("choose {p_str} in {dom_str} {{ {b_str} }}")
            }
            ExprKind::If { cond, then_br, else_br } => {
                let c = self.emit_expr(cond, scope, Some(&Ty::Bool));
                let t = self.emit_expr(then_br, scope, expected);
                let e = self.emit_expr(else_br, scope, expected);
                format!("if {c} {{ {t} }} else {{ {e} }}")
            }
            ExprKind::Case { arms, other } => {
                let mut out = String::new();
                for (i, (g, v)) in arms.iter().enumerate() {
                    let gs = self.emit_expr(g, scope, Some(&Ty::Bool));
                    let vs = self.emit_expr(v, scope, expected);
                    if i == 0 {
                        out.push_str(&format!("if {gs} {{ {vs} }}"));
                    } else {
                        out.push_str(&format!(" else if {gs} {{ {vs} }}"));
                    }
                }
                if let Some(o) = other {
                    let os = self.emit_expr(o, scope, expected);
                    out.push_str(&format!(" else {{ {os} }}"));
                } else if let Some((_, last_v)) = arms.last() {
                    // Spock `if` requires `else`; repeat last arm as fallback (TLA+ CASE is partial).
                    let vs = self.emit_expr(last_v, scope, expected);
                    out.push_str(&format!(" else {{ {vs} }}"));
                }
                out
            }
            ExprKind::Let { defs, body } => {
                let mut inner = scope.clone();
                let mut stmts = Vec::new();
                for ld in defs {
                    if ld.params.is_empty() {
                        let sp = to_snake(&ld.name);
                        let val = self.emit_expr(&ld.body, &inner, None);
                        // Track local set type if SetFilter over split tag-set!
                        if let Some(lt) = self.guess_expr_ty(&ld.body, &inner) {
                            inner.local_tys.insert(ld.name.clone(), lt);
                        }
                        inner.locals.insert(ld.name.clone(), sp.clone());
                        stmts.push(format!("let {sp} = {val};"));
                    }
                }
                let tail = self.emit_expr(body, &inner, expected);
                format!("{{ {} {tail} }}", stmts.join(" "))
            }
            ExprKind::SetLit(items) => {
                let elem_exp = match expected {
                    Some(Ty::Set(e)) => Some(e.as_ref()),
                    _ => None,
                };
                let parts: Vec<String> =
                    items.iter().map(|it| self.emit_expr(it, scope, elem_exp)).collect();
                format!("{{{}}}", parts.join(", "))
            }
            ExprKind::SetFilter { bound, filter } => self.emit_set_filter(bound, filter, scope),
            ExprKind::SetMap { expr: body, bounds } => {
                // Optimization: `{ s[i] : i \in DOMAIN s }` -> `s.elements()` when `s: Seq<_>`!
                if self.opts.optimize
                    && bounds.len() == 1
                    && bounds[0].pats.len() == 1
                    && let BoundPat::Ident(iv) = &bounds[0].pats[0]
                    && let ExprKind::Prefix(PrefixOp::Domain, seq_e) = &bounds[0].domain.kind
                    && let ExprKind::FuncApply { base, args } = &body.kind
                    && args.len() == 1
                    && matches!(&args[0].kind, ExprKind::Ident(x) if x == iv)
                    && matches!(self.guess_expr_ty(seq_e, scope), Some(Ty::Seq(_)))
                {
                    let ss = self.emit_expr(base, scope, None);
                    return format!("{}.elements()", wrap_recv(&ss, base));
                }
                let mut inner = scope.clone();
                let bs = self.emit_binders_into(bounds, scope, &mut inner);
                let b = self.emit_expr(body, &inner, None);
                format!("{{ {b} for {bs} }}")
            }
            ExprKind::FuncLit { bounds, body } => {
                let (k_exp, v_exp) = match expected {
                    Some(Ty::Map(k, v)) => (Some(k.as_ref()), Some(v.as_ref())),
                    _ => (None, None),
                };
                let _ = k_exp;
                // Optimization: `[x \in D |-> IF x = k THEN v ELSE f[x]]` -> `f.update(k, v)`!
                if self.opts.optimize
                    && bounds.len() == 1
                    && bounds[0].pats.len() == 1
                    && let BoundPat::Ident(x) = &bounds[0].pats[0]
                    && let ExprKind::If { cond, then_br, else_br } = &body.kind
                    && let ExprKind::Infix(InfixOp::Eq, a, b) = &cond.kind
                    && let ExprKind::FuncApply { base: f, args } = &else_br.kind
                    && args.len() == 1
                    && matches!(&args[0].kind, ExprKind::Ident(ax) if ax == x)
                {
                    let key_expr = if matches!(&a.kind, ExprKind::Ident(n) if n == x) {
                        Some(b.as_ref())
                    } else if matches!(&b.kind, ExprKind::Ident(n) if n == x) {
                        Some(a.as_ref())
                    } else {
                        None
                    };
                    if let Some(ke) = key_expr {
                        let fs = self.emit_expr(f, scope, None);
                        let ks = self.emit_expr(ke, scope, None);
                        let vs = self.emit_expr(then_br, scope, v_exp);
                        return format!("{fs}.update({ks}, {vs})");
                    }
                }
                let mut inner = scope.clone();
                let bs = self.emit_binders_into(bounds, scope, &mut inner);
                let keys: Vec<String> = bounds
                    .iter()
                    .flat_map(|b| b.pats.iter())
                    .map(|p| match p {
                        BoundPat::Ident(n) => {
                            inner.locals.get(n).cloned().unwrap_or_else(|| to_snake(n))
                        }
                        BoundPat::Tuple(ns) => {
                            let xs: Vec<_> = ns.iter().map(|n| to_snake(n)).collect();
                            format!("({})", xs.join(", "))
                        }
                    })
                    .collect();
                let key_s = if keys.len() == 1 {
                    keys[0].clone()
                } else {
                    format!("({})", keys.join(", "))
                };
                let val_s = self.emit_expr(body, &inner, v_exp);
                format!("{{ {key_s} -> {val_s} for {bs} }}")
            }
            ExprKind::FuncSet { domain, codomain } => {
                let d = self.emit_set_value(domain, scope);
                let c = self.emit_set_value(codomain, scope);
                format!("maps({d}, {c})")
            }
            ExprKind::FuncApply { base, args } => {
                let b_str = self.emit_expr(base, scope, None);
                let b_ty = self.guess_expr_ty(base, scope);
                if matches!(b_ty, Some(Ty::Seq(_))) && args.len() == 1 {
                    // TLA+ sequences are 1-indexed; Spock sequences are 0-indexed!
                    let idx = self.emit_seq_index(&args[0], scope);
                    return format!("{b_str}[{idx}]");
                }
                if matches!(b_ty, Some(Ty::Tuple(_)))
                    && args.len() == 1
                    && let ExprKind::Int(n) = args[0].kind
                    && n >= 1
                {
                    return format!("{b_str}.{}", n - 1);
                }
                let a_strs: Vec<String> =
                    args.iter().map(|a| self.emit_expr(a, scope, None)).collect();
                let key = if a_strs.len() == 1 {
                    a_strs[0].clone()
                } else {
                    format!("({})", a_strs.join(", "))
                };
                format!("{b_str}[{key}]")
            }
            ExprKind::RecordLit(fields) => self.emit_record_lit(fields, scope),
            ExprKind::FieldAccess(base, field) => {
                // Check destructured tagged-enum fields first!
                if let ExprKind::Ident(n) = &base.kind
                    && let Some(fmap) = scope.destructured_fields.get(n)
                    && let Some(local) = fmap.get(field)
                {
                    return local.clone();
                }
                let b = self.emit_expr(base, scope, None);
                format!("{b}.{}", to_snake(field))
            }
            ExprKind::TupleLit(items) => {
                if items.is_empty() {
                    return "[]".into();
                }
                if matches!(expected, Some(Ty::Seq(_))) {
                    let elem_ty = match expected {
                        Some(Ty::Seq(t)) => Some(t.as_ref()),
                        _ => None,
                    };
                    let ps: Vec<String> =
                        items.iter().map(|it| self.emit_expr(it, scope, elem_ty)).collect();
                    return format!("[{}]", ps.join(", "));
                }
                let ps: Vec<String> = items
                    .iter()
                    .enumerate()
                    .map(|(i, it)| {
                        let exp_i = match expected {
                            Some(Ty::Tuple(ts)) => ts.get(i),
                            _ => None,
                        };
                        self.emit_expr(it, scope, exp_i)
                    })
                    .collect();
                format!("({})", ps.join(", "))
            }
            ExprKind::Except { base, updates } => self.emit_except(base, updates, scope, expected),
            ExprKind::ModuleRef { prefix, op } => {
                let defs_owned = self.defs_owned();
                if let Some(sub) = crate::infer::resolve_subexpr_ref(prefix, op, &defs_owned) {
                    return self.emit_expr(sub, scope, expected);
                }
                format!("/* TODO(migrate): {}! */ false", prefix.join("!"))
            }
            ExprKind::Unsupported(txt) => format!("/* TODO(migrate): {txt} */ false"),
            _ => "/* TODO(migrate): expr */ false".into(),
        }
    }

    fn emit_ident(&self, name: &str, scope: &Scope) -> String {
        if let Some(l) = scope.locals.get(name) {
            return l.clone();
        }
        if self.env.sentinels.contains_key(name) {
            return "None".into();
        }
        if self.env.atom_members.contains_key(name) {
            return name.to_string();
        }
        if self.var_set.contains(name) {
            let f = &self.var_names[name];
            return if scope.in_state_method { format!("self.{f}") } else { f.clone() };
        }
        if let Some(ci) = self.env.consts.get(name) {
            return ci.spock_name.clone();
        }
        if let Some(ty) = self.env.set_def_types.get(name) {
            return self.set_expr_for_type(ty);
        }
        if let Some(sig) = self.env.ops.get(name)
            && let Some(sp) = self.op_names.get(name)
        {
            // If referencing an elided TypeOK inside another invariant (e.g. `Inv == TypeOK /\ ...`),
            // substitute `true` since State types already enforce it!
            if !self.opts.keep_typeok
                && is_type_invariant_name(name)
                && self.defs.get(name).is_some_and(|d| self.is_typeok_fully_covered(d))
            {
                return "true".into();
            }
            return if sig.uses_state && scope.in_state_method {
                format!("self.{sp}()")
            } else if sig.params.is_empty() {
                format!("{sp}()")
            } else {
                sp.clone()
            };
        }
        to_snake(name)
    }

    /// Render a Spock set expression for a TLA+ domain/set expression (converting type names
    /// like `RM` or `Node` into valid Spock set expressions `{ x for x: RM }` / `0..N`).
    fn emit_set_value(&mut self, expr: &Expr, scope: &Scope) -> String {
        match &expr.kind {
            ExprKind::Ident(n) => {
                if let Some(ty) = self.env.set_def_types.get(n) {
                    return self.set_expr_for_type(ty);
                }
                self.emit_expr(expr, scope, None)
            }
            _ => self.emit_expr(expr, scope, None),
        }
    }

    fn set_expr_for_type(&self, ty: &Ty) -> String {
        match ty {
            Ty::Bool => "{true, false}".into(),
            Ty::Range { lo, hi, inclusive } => {
                if *inclusive {
                    format!("{lo}..={hi}")
                } else {
                    format!("{lo}..{hi}")
                }
            }
            Ty::Alias(a) => {
                if let Some(inner) = self.env.aliases.get(a) {
                    self.set_expr_for_type(inner)
                } else {
                    format!("{{ x for x: {a} }}")
                }
            }
            Ty::Enum(en) => {
                if let Some(ed) = self.env.enums.get(en) {
                    let vs: Vec<String> =
                        ed.variants.iter().map(|(_, v)| self.env.format_ctor(en, v)).collect();
                    format!("{{{}}}", vs.join(", "))
                } else {
                    format!("{{ x for x: {en} }}")
                }
            }
            Ty::Atom(a) => format!("{{ x for x: {a} }}"),
            Ty::Struct(sn) => {
                if let Some(sd) = self.env.structs.get(sn) {
                    let fnames: Vec<String> = sd.fields.iter().map(|(f, _)| to_snake(f)).collect();
                    let binders: Vec<String> = sd
                        .fields
                        .iter()
                        .map(|(f, ft)| {
                            let sf = to_snake(f);
                            if ft.is_finite_type(self.env) && !matches!(ft, Ty::Range { .. }) {
                                format!("{sf}: {}", ft.render())
                            } else {
                                format!("{sf} in {}", self.set_expr_for_type(ft))
                            }
                        })
                        .collect();
                    format!("{{ {sn} {{ {} }} for {} }}", fnames.join(", "), binders.join(", "))
                } else {
                    format!("/* TODO: set of {sn} */ {{}}")
                }
            }
            other => format!("/* TODO: set of {} */ {{}}", other.render()),
        }
    }

    fn emit_infix(
        &mut self,
        op: &InfixOp,
        lhs: &Expr,
        rhs: &Expr,
        scope: &Scope,
        _expected: Option<&Ty>,
    ) -> String {
        // Optimization: `S = {}` / `s = <<>>` -> `S.is_empty()`, `S # {}` / `s # <<>>` -> `!S.is_empty()`
        // AND `{x \in S : P} # {}` -> `exists x in S { P }`!
        if self.opts.optimize && matches!(op, InfixOp::Eq | InfixOp::Neq) {
            let is_neq = matches!(op, InfixOp::Neq);
            let is_empty_lit = |e: &Expr| matches!(&e.kind, ExprKind::SetLit(xs) | ExprKind::TupleLit(xs) if xs.is_empty());
            let empty_side = if is_empty_lit(rhs) {
                Some(lhs)
            } else if is_empty_lit(lhs) {
                Some(rhs)
            } else {
                None
            };
            if let Some(other) = empty_side {
                if let ExprKind::SetFilter { bound, filter } = &other.kind {
                    let mut inner = scope.clone();
                    let bs = self.emit_binders_into(std::slice::from_ref(bound), scope, &mut inner);
                    let f = self.emit_expr(filter, &inner, Some(&Ty::Bool));
                    return if is_neq {
                        format!("exists {bs} {{ {f} }}")
                    } else {
                        format!("!exists {bs} {{ {f} }}")
                    };
                }
                let os = self.emit_expr(other, scope, None);
                let base_call = if matches!(other.kind, ExprKind::Infix(..) | ExprKind::Prefix(..))
                {
                    format!("({os}).is_empty()")
                } else {
                    format!("{os}.is_empty()")
                };
                return if is_neq { format!("!{base_call}") } else { base_call };
            }
        }

        // Idiomatic Spock: `tmPrepared = RM` (set variable == finite Atom/Enum type) ->
        // `all rm: RM { rm in self.tm_prepared }`!
        if matches!(op, InfixOp::Eq)
            && let ExprKind::Ident(tn) = &rhs.kind
            && let Some(ty) = self.env.set_def_types.get(tn)
            && ty.is_finite_type(self.env)
            && let Some(Ty::Set(_)) = self.guess_expr_ty(lhs, scope)
        {
            let ls = self.emit_expr(lhs, scope, None);
            let bv = to_snake(tn);
            return format!("all {bv}: {} {{ {bv} in {ls} }}", ty.render());
        }

        // Tag-set split membership: `[type |-> "2a", bal |-> b, val |-> v] \in msgs`
        if matches!(op, InfixOp::In | InfixOp::NotIn)
            && let ExprKind::Ident(v) = &rhs.kind
            && let Some(sv) = self.split_vars.get(v).cloned()
            && let ExprKind::RecordLit(fields) = &lhs.kind
            && let Some((_, tag_e)) = fields.iter().find(|(k, _)| k == &sv.tag_field)
            && let ExprKind::Str(tag) = &tag_e.kind
            && let Some(bucket) = sv.tags.get(tag)
        {
            let neg = if matches!(op, InfixOp::NotIn) { "!" } else { "" };
            if let Some(sname) = &bucket.struct_name {
                let mut fstrs = Vec::new();
                for (bf, bty) in &bucket.fields {
                    if let Some((_, fval)) = fields.iter().find(|(k, _)| k == bf) {
                        let sp_f = to_snake(bf);
                        let fv = self.emit_expr(fval, scope, Some(bty));
                        fstrs.push(if fv == sp_f { sp_f } else { format!("{sp_f}: {fv}") });
                    }
                }
                return format!(
                    "{neg}({sname} {{ {} }} in self.{})",
                    fstrs.join(", "),
                    bucket.field_name
                );
            } else {
                return format!("{neg}self.{}", bucket.field_name);
            }
        }

        // Optimization: `x \in {"a", "b"}` (small literal set, <= 3 items) -> `x == A || x == B`!
        if self.opts.optimize
            && matches!(op, InfixOp::In | InfixOp::NotIn)
            && let ExprKind::SetLit(items) = &rhs.kind
            && !items.is_empty()
            && items.len() <= 3
            && items.iter().all(|it| {
                matches!(it.kind, ExprKind::Str(_) | ExprKind::Int(_) | ExprKind::Bool(_))
            })
        {
            let lty = self.guess_expr_ty(lhs, scope);
            let ls = self.emit_expr(lhs, scope, lty.as_ref());
            let clauses: Vec<String> = items
                .iter()
                .map(|it| format!("{ls} == {}", self.emit_expr(it, scope, lty.as_ref())))
                .collect();
            let joined = clauses.join(" || ");
            return if matches!(op, InfixOp::NotIn) {
                format!("!({joined})")
            } else if clauses.len() > 1 {
                format!("({joined})")
            } else {
                joined
            };
        }

        // Idiomatic Nat / Int membership rewrites:
        // `x \in Nat` -> `x >= 0`, `x \in Nat \ {0}` -> `x >= 1`, `x \in Int` -> `true`!
        if matches!(op, InfixOp::In) {
            if matches!(rhs.kind, ExprKind::NatSet) {
                let l = self.emit_expr(lhs, scope, Some(&Ty::Int));
                return format!("{l} >= 0");
            }
            if matches!(rhs.kind, ExprKind::IntSet) {
                return "true".into();
            }
            if let ExprKind::Infix(InfixOp::SetMinus, base, sub) = &rhs.kind
                && matches!(base.kind, ExprKind::NatSet)
                && let ExprKind::SetLit(xs) = &sub.kind
                && xs.len() == 1
                && matches!(xs[0].kind, ExprKind::Int(0))
            {
                let l = self.emit_expr(lhs, scope, Some(&Ty::Int));
                return format!("{l} >= 1");
            }
        }

        // Cartesian product: `A \X B` -> `{ (a, b) for a in A, b in B }`!
        if matches!(op, InfixOp::CartProd) {
            let mut factors = Vec::new();
            flatten_cart_prod(lhs, &mut factors);
            flatten_cart_prod(rhs, &mut factors);
            let mut binders = Vec::new();
            let mut vars = Vec::new();
            for (idx, f) in factors.iter().enumerate() {
                let v = format!("c{idx}");
                let ds = self.emit_set_value(f, scope);
                binders.push(format!("{v} in {ds}"));
                vars.push(v);
            }
            return format!("{{ ({}) for {} }}", vars.join(", "), binders.join(", "));
        }

        // Range: `0 .. N - 1` -> `0..N`, `0 .. N` -> `0..=N`
        if matches!(op, InfixOp::Range) {
            let l = self.emit_expr(lhs, scope, Some(&Ty::Int));
            if self.opts.optimize
                && let ExprKind::Infix(InfixOp::Sub, base, one) = &rhs.kind
                && matches!(one.kind, ExprKind::Int(1))
            {
                let h = self.emit_expr(base, scope, Some(&Ty::Int));
                return format!("{l}..{h}");
            }
            let r = self.emit_expr(rhs, scope, Some(&Ty::Int));
            return format!("{l}..={r}");
        }

        // Equality / inequality: propagate enum or Option expected type across `=` / `#`!
        if matches!(op, InfixOp::Eq | InfixOp::Neq) {
            let lty = self.guess_expr_ty(lhs, scope);
            let rty = self.guess_expr_ty(rhs, scope);
            let unified = match (&lty, &rty) {
                (Some(Ty::Option(_)), _) => lty.clone(),
                (_, Some(Ty::Option(_))) => rty.clone(),
                (Some(Ty::Enum(_)), _) => lty.clone(),
                (_, Some(Ty::Enum(_))) => rty.clone(),
                (Some(t), _) => Some(t.clone()),
                (_, Some(t)) => Some(t.clone()),
                _ => None,
            };
            let ls = self.emit_expr(lhs, scope, unified.as_ref());
            let rs = self.emit_expr(rhs, scope, unified.as_ref());
            let ls = if is_comparison_expr(lhs) { format!("({ls})") } else { ls };
            let rs = if is_comparison_expr(rhs) { format!("({rs})") } else { rs };
            let sym = if matches!(op, InfixOp::Eq) { "==" } else { "!=" };
            return format!("{ls} {sym} {rs}");
        }

        // Set operations need set values if an operand is a type name (e.g. `Node \ {0}`).
        if matches!(op, InfixOp::Cup | InfixOp::Cap | InfixOp::SetMinus | InfixOp::SubsetEq) {
            let l = self.emit_set_value(lhs, scope);
            let r = self.emit_set_value(rhs, scope);
            let sym = match op {
                InfixOp::Cup => "|",
                InfixOp::Cap => "&",
                InfixOp::SetMinus => "-",
                InfixOp::SubsetEq => "<=",
                _ => unreachable!(),
            };
            let lp = if l.contains("..") && !l.starts_with('(') && !l.starts_with('{') {
                format!("({l})")
            } else {
                l
            };
            let rp = if r.contains("..") && !r.starts_with('(') && !r.starts_with('{') {
                format!("({r})")
            } else {
                r
            };
            return format!("{lp} {sym} {rp}");
        }

        if matches!(op, InfixOp::In | InfixOp::NotIn) {
            // `x \in Seq(S)` -> `all _e in x.elements() { _e in S }`
            if let ExprKind::Apply { callee, args } = &rhs.kind
                && matches!(&callee.kind, ExprKind::Ident(n) if n == "Seq")
                && args.len() == 1
            {
                let l = self.emit_expr(lhs, scope, None);
                let s_dom = self.emit_set_value(&args[0], scope);
                let check = format!("all _e in {}.elements() {{ _e in {s_dom} }}", wrap_recv(&l, lhs));
                return if matches!(op, InfixOp::NotIn) {
                    format!("!({check})")
                } else {
                    check
                };
            }
            let rty = self.guess_expr_ty(rhs, scope);
            let elem_exp = match &rty {
                Some(Ty::Set(e)) => Some(e.as_ref()),
                _ => None,
            };
            // Safe Option<T> unwrap inside tuple membership:
            // `(a, opt_b) in set_of_pairs` where `opt_b: Option<V>` and `set: Set<(A, V)>` ->
            // `match opt_b { Some(v) => (a, v) in set, None => false }` (used in Paxos Inv2/Inv3!).
            if let ExprKind::TupleLit(elems) = &lhs.kind
                && let Some(Ty::Tuple(exp_tys)) = elem_exp
                && elems.len() == exp_tys.len()
            {
                let opt_idx = elems.iter().enumerate().position(|(i, el)| {
                    !matches!(exp_tys[i], Ty::Option(_))
                        && matches!(self.guess_expr_ty(el, scope), Some(Ty::Option(_)))
                });
                if let Some(oi) = opt_idx {
                    let opt_str = self.emit_expr(&elems[oi], scope, None);
                    let mut tuple_parts = Vec::new();
                    for (i, el) in elems.iter().enumerate() {
                        if i == oi {
                            tuple_parts.push("_val".to_string());
                        } else {
                            tuple_parts.push(self.emit_expr(el, scope, Some(&exp_tys[i])));
                        }
                    }
                    let r = self.emit_set_value(rhs, scope);
                    let mem = format!("({}) in {r}", tuple_parts.join(", "));
                    let m = format!("match {opt_str} {{ Some(_val) => {mem}, None => false }}");
                    return if matches!(op, InfixOp::NotIn) { format!("!({m})") } else { m };
                }
            }
            let l = self.emit_expr(lhs, scope, elem_exp);
            let r = self.emit_set_value(rhs, scope);
            return if matches!(op, InfixOp::NotIn) {
                format!("!({l} in {r})")
            } else {
                format!("{l} in {r}")
            };
        }

        if matches!(op, InfixOp::MapTo) {
            let l = self.emit_expr(lhs, scope, None);
            let r = self.emit_expr(rhs, scope, None);
            return format!("{{ {l} -> {r} }}");
        }

        let (l_exp, r_exp) = match op {
            InfixOp::And | InfixOp::Or | InfixOp::Implies | InfixOp::Iff => {
                (Some(Ty::Bool), Some(Ty::Bool))
            }
            InfixOp::Lt
            | InfixOp::Le
            | InfixOp::Gt
            | InfixOp::Ge
            | InfixOp::Add
            | InfixOp::Sub
            | InfixOp::Mul
            | InfixOp::Div
            | InfixOp::Mod => (Some(Ty::Int), Some(Ty::Int)),
            _ => (None, None),
        };
        let l = self.emit_bin_operand(lhs, op, true, scope, l_exp.as_ref());
        let r = self.emit_bin_operand(rhs, op, false, scope, r_exp.as_ref());
        let sym = match op {
            InfixOp::And => "&&",
            InfixOp::Or => "||",
            InfixOp::Implies => "==>",
            InfixOp::Iff => "==",
            InfixOp::Lt => "<",
            InfixOp::Le => "<=",
            InfixOp::Gt => ">",
            InfixOp::Ge => ">=",
            InfixOp::Add => "+",
            InfixOp::Sub => "-",
            InfixOp::Mul => "*",
            InfixOp::Div => "/",
            InfixOp::Mod => {
                // TLA+ `%` is Euclidean modulo (always in `0..b` for `b > 0`), whereas Spock `%`
                // is truncated remainder. When LHS may be negative (contains `-` or unary `-`),
                // emit Euclidean `((l % r) + r) % r` for exact parity!
                if expr_may_be_negative(lhs) {
                    return format!("((({l}) % {r}) + {r}) % {r}");
                }
                "%"
            }
            InfixOp::Concat => "++",
            InfixOp::LeadsTo => {
                return self.emit_temporal_expr(&Expr::new(
                    ExprKind::Infix(InfixOp::LeadsTo, Box::new(lhs.clone()), Box::new(rhs.clone())),
                    lhs.span,
                ));
            }
            other => return format!("/* TODO: op {other:?} */ ({l}, {r})"),
        };
        format!("{l} {sym} {r}")
    }

    fn emit_bin_operand(
        &mut self,
        e: &Expr,
        parent_op: &InfixOp,
        _is_lhs: bool,
        scope: &Scope,
        exp: Option<&Ty>,
    ) -> String {
        let s = self.emit_expr(e, scope, exp);
        let needs_parens = match &e.kind {
            ExprKind::Infix(child_op, _, _) => {
                prec(child_op) < prec(parent_op)
                    || (matches!(
                        parent_op,
                        InfixOp::Sub | InfixOp::Div | InfixOp::Implies | InfixOp::Iff
                    ) && prec(child_op) == prec(parent_op))
                    || (matches!(parent_op, InfixOp::Iff | InfixOp::Eq | InfixOp::Neq)
                        && is_comparison_expr(e))
            }
            ExprKind::ConjList(_) if prec(&InfixOp::And) < prec(parent_op) => true,
            ExprKind::DisjList(_) if prec(&InfixOp::Or) < prec(parent_op) => true,
            ExprKind::If { .. } | ExprKind::Case { .. } => true,
            _ => false,
        };
        if needs_parens { format!("({s})") } else { s }
    }

    fn emit_apply(&mut self, callee: &Expr, args: &[Expr], scope: &Scope) -> String {
        if let ExprKind::Ident(fname) = &callee.kind {
            match fname.as_str() {
                "IsFiniteSet" if args.len() == 1 => {
                    return "true".into();
                }
                "Cardinality" | "Len" if args.len() == 1 => {
                    let s = self.emit_expr(&args[0], scope, None);
                    return format!("{}.len()", wrap_recv(&s, &args[0]));
                }
                "Head" if args.len() == 1 => {
                    let s = self.emit_expr(&args[0], scope, None);
                    return format!("{}.head()", wrap_recv(&s, &args[0]));
                }
                "Tail" if args.len() == 1 => {
                    let s = self.emit_expr(&args[0], scope, None);
                    return format!("{}.tail()", wrap_recv(&s, &args[0]));
                }
                "Append" if args.len() == 2 => {
                    let s = self.emit_expr(&args[0], scope, None);
                    let x = self.emit_expr(&args[1], scope, None);
                    return format!("{}.push({x})", wrap_recv(&s, &args[0]));
                }
                "SubSeq" if args.len() == 3 => {
                    let s = self.emit_expr(&args[0], scope, None);
                    let lo = self.emit_seq_index(&args[1], scope);
                    let hi = self.emit_expr(&args[2], scope, Some(&Ty::Int));
                    return format!("{}.slice({lo}, {hi})", wrap_recv(&s, &args[0]));
                }
                // Optimization: `ToSet(SelectSeq(s, pred))` -> `{ x for x in s.elements() if pred(x) }`!
                "ToSet" if args.len() == 1 => {
                    if let ExprKind::Apply { callee: inner_c, args: inner_a } = &args[0].kind
                        && matches!(&inner_c.kind, ExprKind::Ident(n) if n == "SelectSeq")
                        && inner_a.len() == 2
                    {
                        let ss = self.emit_expr(&inner_a[0], scope, None);
                        let pred = self.emit_expr(&inner_a[1], scope, None);
                        return format!(
                            "{{ _e for _e in {}.elements() if {pred}(_e) }}",
                            wrap_recv(&ss, &inner_a[0])
                        );
                    }
                    let ss = self.emit_expr(&args[0], scope, None);
                    return format!("{}.elements()", wrap_recv(&ss, &args[0]));
                }
                _ => {
                    if let Some(sig) = self.env.ops.get(fname)
                        && let Some(sp) = self.op_names.get(fname).cloned()
                    {
                        let a_strs: Vec<String> = args
                            .iter()
                            .enumerate()
                            .map(|(i, a)| {
                                let exp = sig.params.get(i).map(|(_, t)| t);
                                self.emit_expr(a, scope, exp)
                            })
                            .collect();
                        return if sig.uses_state && scope.in_state_method {
                            format!("self.{sp}({})", a_strs.join(", "))
                        } else {
                            format!("{sp}({})", a_strs.join(", "))
                        };
                    }
                }
            }
        }
        let cs = self.emit_expr(callee, scope, None);
        let a_strs: Vec<String> = args.iter().map(|a| self.emit_expr(a, scope, None)).collect();
        format!("{cs}({})", a_strs.join(", "))
    }

    fn emit_quant(
        &mut self,
        kind: QuantKind,
        bounds: &[QuantBound],
        body: &Expr,
        scope: &Scope,
    ) -> String {
        let kw = match kind {
            QuantKind::Forall => "all",
            QuantKind::Exists => "exists",
        };
        let mut inner = scope.clone();

        // Handle tag-set splitting inside `\E m \in msgs : m.type = "2a" /\ ...`
        // or `\A m \in msgs : m.type = "1b" => ...`!
        if bounds.len() == 1
            && bounds[0].pats.len() == 1
            && let BoundPat::Ident(mvar) = &bounds[0].pats[0]
            && let ExprKind::Ident(set_var) = &bounds[0].domain.kind
            && let Some(sv) = self.split_vars.get(set_var).cloned()
        {
            if kind == QuantKind::Exists
                && let Some((tag, rest)) = extract_tag_guard(body, mvar, &sv.tag_field)
                && let Some(bucket) = sv.tags.get(&tag)
            {
                let sm = to_snake(mvar);
                inner.locals.insert(mvar.clone(), sm.clone());
                let combined = if rest.is_empty() {
                    Expr::new(ExprKind::Bool(true), body.span)
                } else {
                    Expr::new(ExprKind::ConjList(rest.into_iter().cloned().collect()), body.span)
                };
                if let Some(sname) = &bucket.struct_name {
                    inner.local_tys.insert(mvar.clone(), Ty::Struct(sname.clone()));
                    let b = self.emit_expr(&combined, &inner, Some(&Ty::Bool));
                    return format!("exists {sm} in self.{} {{ {b} }}", bucket.field_name);
                } else {
                    let b = self.emit_expr(&combined, &inner, Some(&Ty::Bool));
                    return format!("(self.{} && {b})", bucket.field_name);
                }
            }
            if kind == QuantKind::Forall {
                // Distribute conjunction of tag-guarded implications:
                // `\A m \in msgs : (m.type = "1b" => P1) /\ (m.type = "2a" => P2)` ->
                // `(all m in self.msgs_1b { P1 }) && (all m in self.msgs_2a { P2 })`!
                let body_conjs = split_conjuncts(body);
                let mut dist_parts = Vec::new();
                let mut all_tag_guarded = !body_conjs.is_empty();
                for bc in body_conjs {
                    if let ExprKind::Infix(InfixOp::Implies, lhs, rhs) = &bc.kind
                        && let Some((tag, rest)) = extract_tag_guard(lhs, mvar, &sv.tag_field)
                        && let Some(bucket) = sv.tags.get(&tag)
                        && let Some(sname) = &bucket.struct_name
                    {
                        let sm = to_snake(mvar);
                        let mut arm_inner = scope.clone();
                        arm_inner.locals.insert(mvar.clone(), sm.clone());
                        arm_inner.local_tys.insert(mvar.clone(), Ty::Struct(sname.clone()));
                        let rhs_s = self.emit_expr(rhs, &arm_inner, Some(&Ty::Bool));
                        let body_s = if rest.is_empty() {
                            rhs_s
                        } else {
                            let pre = self.emit_expr(
                                &Expr::new(
                                    ExprKind::ConjList(rest.into_iter().cloned().collect()),
                                    lhs.span,
                                ),
                                &arm_inner,
                                Some(&Ty::Bool),
                            );
                            format!("{pre} ==> {rhs_s}")
                        };
                        dist_parts
                            .push(format!("all {sm} in self.{} {{ {body_s} }}", bucket.field_name));
                    } else {
                        all_tag_guarded = false;
                        break;
                    }
                }
                if all_tag_guarded {
                    return dist_parts.join(" && ");
                }
            }
        }

        let bs = self.emit_binders_into(bounds, scope, &mut inner);
        let b = self.emit_expr(body, &inner, Some(&Ty::Bool));
        format!("{kw} {bs} {{ {b} }}")
    }

    fn emit_set_filter(&mut self, bound: &QuantBound, filter: &Expr, scope: &Scope) -> String {
        let mut inner = scope.clone();

        // Tag-set splitting inside `{m \in msgs : m.type = "1b" /\ m.acc \in Q /\ m.bal = b}`!
        if bound.pats.len() == 1
            && let BoundPat::Ident(mvar) = &bound.pats[0]
            && let ExprKind::Ident(set_var) = &bound.domain.kind
            && let Some(sv) = self.split_vars.get(set_var).cloned()
            && let Some((tag, rest)) = extract_tag_guard(filter, mvar, &sv.tag_field)
            && let Some(bucket) = sv.tags.get(&tag)
            && let Some(sname) = &bucket.struct_name
        {
            let sm = to_snake(mvar);
            inner.locals.insert(mvar.clone(), sm.clone());
            inner.local_tys.insert(mvar.clone(), Ty::Struct(sname.clone()));
            if rest.is_empty() {
                return format!("self.{}", bucket.field_name);
            }
            let cond = self.emit_expr(
                &Expr::new(ExprKind::ConjList(rest.into_iter().cloned().collect()), filter.span),
                &inner,
                Some(&Ty::Bool),
            );
            return format!("{{ {sm} for {sm} in self.{} if {cond} }}", bucket.field_name);
        }

        let bs = self.emit_binders_into(std::slice::from_ref(bound), scope, &mut inner);
        let pat_str = match bound.pats.first() {
            Some(BoundPat::Ident(n)) => inner.locals.get(n).cloned().unwrap_or_else(|| to_snake(n)),
            Some(BoundPat::Tuple(ns)) => {
                let xs: Vec<_> = ns.iter().map(|n| to_snake(n)).collect();
                format!("({})", xs.join(", "))
            }
            None => "_".into(),
        };
        let f = self.emit_expr(filter, &inner, Some(&Ty::Bool));
        format!("{{ {pat_str} for {bs} if {f} }}")
    }

    fn emit_binders(&mut self, bounds: &[QuantBound], scope: &Scope) -> String {
        let mut tmp = scope.clone();
        self.emit_binders_into(bounds, scope, &mut tmp)
    }

    fn emit_binders_into(
        &mut self,
        bounds: &[QuantBound],
        outer: &Scope,
        inner: &mut Scope,
    ) -> String {
        let mut parts = Vec::new();
        for b in bounds {
            // Optimization: `k \in DOMAIN f` where `f` is a total map over finite key type `K` -> `k: K`!
            if self.opts.optimize
                && let ExprKind::Prefix(PrefixOp::Domain, map_e) = &b.domain.kind
                && let ExprKind::Ident(mname) = &map_e.kind
                && self.env.total_maps.contains(mname)
                && let Some(Ty::Map(kty, _)) = self.env.vars.get(mname)
                && kty.is_finite_type(self.env)
            {
                for p in &b.pats {
                    let ps = bind_pat_typed(p, kty, inner);
                    parts.push(format!("{ps}: {}", kty.render()));
                }
                continue;
            }

            // If domain is a finite Spock type name (e.g. `rm \in RM`, `i \in Node`), emit `rm: RM`!
            if let ExprKind::Ident(dn) = &b.domain.kind
                && let Some(ty) = self.env.set_def_types.get(dn)
                && ty.is_finite_type(self.env)
            {
                for p in &b.pats {
                    let ps = bind_pat_typed(p, ty, inner);
                    parts.push(format!("{ps}: {}", ty.render()));
                }
                continue;
            }

            let dom_ty = self.guess_expr_ty(&b.domain, outer);
            let elem_ty = match dom_ty {
                Some(Ty::Set(e)) => Some(*e),
                _ => None,
            };
            let d_str = self.emit_set_value(&b.domain, outer);
            for p in &b.pats {
                let ps = if let Some(et) = &elem_ty {
                    bind_pat_typed(p, et, inner)
                } else {
                    bind_pat_into(p, inner)
                };
                parts.push(format!("{ps} in {d_str}"));
            }
        }
        parts.join(", ")
    }

    fn emit_record_lit(&mut self, fields: &[(String, Expr)], scope: &Scope) -> String {
        if let Some((te, variant)) = self.env.match_tagged_record(fields) {
            let ctor = self.env.format_ctor(&te.name, &variant.ctor_name);
            if variant.fields.is_empty() {
                return ctor;
            }
            let fstrs: Vec<String> = variant
                .fields
                .iter()
                .filter_map(|(fname, fty)| {
                    let (_, val) = fields.iter().find(|(k, _)| k == fname)?;
                    let sp_f = to_snake(fname);
                    let vs = self.emit_expr(val, scope, Some(fty));
                    Some(if vs == sp_f { sp_f } else { format!("{sp_f}: {vs}") })
                })
                .collect();
            return format!("{ctor} {{ {} }}", fstrs.join(", "));
        }
        if let Some(sd) = self.env.match_struct(fields) {
            let fstrs: Vec<String> = sd
                .fields
                .iter()
                .filter_map(|(fname, fty)| {
                    let (_, val) = fields.iter().find(|(k, _)| k == fname)?;
                    let sp_f = to_snake(fname);
                    let vs = self.emit_expr(val, scope, Some(fty));
                    Some(if vs == sp_f { sp_f } else { format!("{sp_f}: {vs}") })
                })
                .collect();
            return format!("{} {{ {} }}", sd.name, fstrs.join(", "));
        }
        let fs: Vec<String> = fields
            .iter()
            .map(|(k, v)| format!("{}: {}", to_snake(k), self.emit_expr(v, scope, None)))
            .collect();
        format!("/* TODO: struct */ {{ {} }}", fs.join(", "))
    }

    fn emit_except(
        &mut self,
        base: &Expr,
        updates: &[ExceptUpdate],
        scope: &Scope,
        expected: Option<&Ty>,
    ) -> String {
        let base_str = self.emit_expr(base, scope, expected);
        let base_ty = expected.cloned().or_else(|| self.guess_expr_ty(base, scope));

        // Optimization: merge multi-field struct updates `[r EXCEPT !.a = e1, !.b = e2]`
        // into a single `Struct { ..r, a: e1, b: e2 }`!
        if let Some(Ty::Struct(sname)) = &base_ty
            && updates.len() >= 2
            && updates
                .iter()
                .all(|u| u.path.len() == 1 && matches!(u.path[0], ExceptStep::Field(_)))
        {
            let mut field_assigns = Vec::new();
            for upd in updates {
                let ExceptStep::Field(f) = &upd.path[0] else { unreachable!() };
                let sp_f = to_snake(f);
                let fty = self
                    .env
                    .structs
                    .get(sname)
                    .and_then(|sd| sd.fields.iter().find(|(k, _)| k == f))
                    .map(|(_, t)| t.clone());
                let mut inner_scope = scope.clone();
                inner_scope.at_expr = Some(format!("{base_str}.{sp_f}"));
                let val = self.emit_expr(&upd.value, &inner_scope, fty.as_ref());
                field_assigns.push(format!("{sp_f}: {val}"));
            }
            return format!("{sname} {{ ..{base_str}, {} }}", field_assigns.join(", "));
        }

        let mut cur = base_str;
        for upd in updates {
            cur = self.apply_except_path(&cur, base_ty.as_ref(), &upd.path, &upd.value, scope);
        }
        cur
    }

    fn apply_except_path(
        &mut self,
        base_str: &str,
        base_ty: Option<&Ty>,
        path: &[ExceptStep],
        val_expr: &Expr,
        scope: &Scope,
    ) -> String {
        let Some((first, rest)) = path.split_first() else {
            return self.emit_expr(val_expr, scope, base_ty);
        };
        match first {
            ExceptStep::Index(args) => {
                let is_seq = matches!(base_ty, Some(Ty::Seq(_)));
                let elem_ty = match base_ty {
                    Some(Ty::Map(_, v)) => Some(v.as_ref()),
                    Some(Ty::Seq(t)) => Some(t.as_ref()),
                    _ => None,
                };
                let key_str = if is_seq && args.len() == 1 {
                    self.emit_seq_index(&args[0], scope)
                } else {
                    let ps: Vec<String> =
                        args.iter().map(|a| self.emit_expr(a, scope, None)).collect();
                    if ps.len() == 1 { ps[0].clone() } else { format!("({})", ps.join(", ")) }
                };
                let indexed = format!("{base_str}[{key_str}]");
                let mut inner_scope = scope.clone();
                inner_scope.at_expr = Some(indexed.clone());
                inner_scope.at_ty = elem_ty.cloned();
                let new_val = if rest.is_empty() {
                    self.emit_expr(val_expr, &inner_scope, elem_ty)
                } else {
                    self.apply_except_path(&indexed, elem_ty, rest, val_expr, &inner_scope)
                };
                format!("{base_str}.update({key_str}, {new_val})")
            }
            ExceptStep::Field(f) => {
                let sp_f = to_snake(f);
                let (sname, fty) = match base_ty {
                    Some(Ty::Struct(sn)) => {
                        let ft = self
                            .env
                            .structs
                            .get(sn)
                            .and_then(|sd| sd.fields.iter().find(|(k, _)| k == f))
                            .map(|(_, t)| t.clone());
                        (sn.clone(), ft)
                    }
                    _ => ("/* TODO: Struct */".into(), None),
                };
                let accessed = format!("{base_str}.{sp_f}");
                let mut inner_scope = scope.clone();
                inner_scope.at_expr = Some(accessed.clone());
                inner_scope.at_ty = fty.clone();
                let new_val = if rest.is_empty() {
                    self.emit_expr(val_expr, &inner_scope, fty.as_ref())
                } else {
                    self.apply_except_path(&accessed, fty.as_ref(), rest, val_expr, &inner_scope)
                };
                format!("{sname} {{ ..{base_str}, {sp_f}: {new_val} }}")
            }
        }
    }

    fn emit_seq_index(&mut self, expr: &Expr, scope: &Scope) -> String {
        if let ExprKind::Int(n) = expr.kind {
            return (n - 1).to_string();
        }
        let s = self.emit_expr(expr, scope, Some(&Ty::Int));
        format!("{s} - 1")
    }

    fn guess_expr_ty(&self, expr: &Expr, scope: &Scope) -> Option<Ty> {
        match &expr.kind {
            ExprKind::Bool(_) => Some(Ty::Bool),
            ExprKind::Int(_) => Some(Ty::Int),
            ExprKind::PrevFuncVal => scope.at_ty.clone(),
            ExprKind::Ident(n) => {
                if let Some(t) = scope.local_tys.get(n) {
                    return Some(t.clone());
                }
                if let Some(t) = self.env.vars.get(n) {
                    return Some(t.clone());
                }
                if let Some(si) = self.env.sentinels.get(n) {
                    return Some(Ty::Option(Box::new(si.base_ty.clone())));
                }
                if let Some(at) = self.env.atom_members.get(n) {
                    return Some(Ty::Atom(at.clone()));
                }
                if let Some(ci) = self.env.consts.get(n) {
                    return Some(ci.ty.clone());
                }
                if let Some(t) = self.env.set_def_types.get(n) {
                    return Some(Ty::Set(Box::new(t.clone())));
                }
                if let Some(sig) = self.env.ops.get(n) {
                    return Some(sig.ret.clone());
                }
                None
            }
            ExprKind::Apply { callee, args } => {
                if let ExprKind::Ident(fname) = &callee.kind {
                    match fname.as_str() {
                        "Head" if args.len() == 1 => {
                            if let Some(Ty::Seq(inner)) = self.guess_expr_ty(&args[0], scope) {
                                return Some(*inner);
                            }
                        }
                        "Tail" | "SelectSeq" | "SubSeq" if !args.is_empty() => {
                            return self.guess_expr_ty(&args[0], scope);
                        }
                        "ToSet" if args.len() == 1 => {
                            if let Some(Ty::Seq(inner)) = self.guess_expr_ty(&args[0], scope) {
                                return Some(Ty::Set(inner));
                            }
                        }
                        _ => {
                            if let Some(sig) = self.env.ops.get(fname) {
                                return Some(sig.ret.clone());
                            }
                        }
                    }
                }
                None
            }
            ExprKind::FuncApply { base, args } => match self.guess_expr_ty(base, scope)? {
                Ty::Map(_, v) => Some(*v),
                Ty::Seq(t) => Some(*t),
                Ty::Tuple(ts) => {
                    if args.len() == 1
                        && let ExprKind::Int(idx) = args[0].kind
                        && idx >= 1
                        && (idx as usize) <= ts.len()
                    {
                        return Some(ts[(idx - 1) as usize].clone());
                    }
                    None
                }
                _ => None,
            },
            ExprKind::FieldAccess(base, field) => {
                if let Some(Ty::Struct(sn)) = self.guess_expr_ty(base, scope) {
                    if let Some(sd) = self.env.structs.get(&sn)
                        && let Some((_, ft)) = sd.fields.iter().find(|(k, _)| k == field)
                    {
                        return Some(ft.clone());
                    }
                    for sv in self.split_vars.values() {
                        for b in sv.tags.values() {
                            if b.struct_name.as_deref() == Some(sn.as_str())
                                && let Some((_, ft)) = b.fields.iter().find(|(k, _)| k == field)
                            {
                                return Some(ft.clone());
                            }
                        }
                    }
                }
                None
            }
            ExprKind::SetFilter { bound, filter } => {
                if bound.pats.len() == 1
                    && let BoundPat::Ident(mvar) = &bound.pats[0]
                    && let ExprKind::Ident(set_var) = &bound.domain.kind
                    && let Some(sv) = self.split_vars.get(set_var)
                    && let Some((tag, _)) = extract_tag_guard(filter, mvar, &sv.tag_field)
                    && let Some(bucket) = sv.tags.get(&tag)
                    && let Some(sname) = &bucket.struct_name
                {
                    return Some(Ty::Set(Box::new(Ty::Struct(sname.clone()))));
                }
                self.guess_expr_ty(&bound.domain, scope)
            }
            _ => None,
        }
    }

    fn emit_model(&mut self, assumption_fns: &[String], out: &mut String) {
        let model_name =
            self.opts.model_name.clone().unwrap_or_else(|| to_snake(&self.module.name));
        out.push_str(&format!("model {model_name} {{\n"));

        for at in self.env.atom_types.values() {
            if !at.model_atoms.is_empty() {
                out.push_str(&format!(
                    "    type {} = {{{}}};\n",
                    at.spock_name,
                    at.model_atoms.join(", ")
                ));
            }
        }
        for ci in self.env.consts.values() {
            if let Some(mv) = &ci.model_value {
                out.push_str(&format!("    const {} = {mv};\n", ci.spock_name));
            }
        }

        out.push_str("    init = State::init;\n");
        out.push_str("    next = State::next;\n");

        if !assumption_fns.is_empty() {
            out.push_str(&format!("    assumptions = [{}];\n", assumption_fns.join(", ")));
        }

        // Invariants (eliding fully statically-covered TypeOK and Init-as-TypeOK when optimizing).
        let mut invs = Vec::new();
        let mut elided_typeoks = Vec::new();
        for inv in &self.cfg.invariants {
            let is_init_inv = self.spec.init_op.as_deref() == Some(inv.as_str());
            if (is_init_inv || (!self.opts.keep_typeok && is_type_invariant_name(inv)))
                && self.defs.get(inv.as_str()).is_some_and(|d| self.is_typeok_fully_covered(d))
            {
                elided_typeoks.push(inv.clone());
                continue;
            }
            if is_init_inv {
                continue;
            }
            if let Some(sp) = self.op_names.get(inv) {
                if self.env.ops.get(inv).is_some_and(|s| s.uses_state) {
                    invs.push(format!("State::{sp}"));
                } else {
                    invs.push(sp.clone());
                }
            }
        }
        if !elided_typeoks.is_empty() {
            self.opts_applied.push(format!(
                "TypeOK elision: {} enforced statically by State field types",
                elided_typeoks.join(", ")
            ));
            out.push_str(&format!(
                "    // {} enforced statically by State's types.\n",
                elided_typeoks.join(", ")
            ));
        }
        if !invs.is_empty() {
            out.push_str(&format!("    invariants = [{}];\n", invs.join(", ")));
        }

        // Constraints.
        let mut cons = Vec::new();
        for c in &self.cfg.constraints {
            if let Some(sp) = self.op_names.get(c) {
                cons.push(format!("State::{sp}"));
            }
        }
        if !cons.is_empty() {
            out.push_str(&format!("    constraints = [{}];\n", cons.join(", ")));
        }

        // Fairness from SPECIFICATION.
        if !self.spec.fairness.is_empty() {
            let f_strs: Vec<String> =
                self.spec.fairness.clone().iter().map(|f| self.emit_fairness(f)).collect();
            out.push_str(&format!("    fairness = [{}];\n", f_strs.join(", ")));
        }

        // Properties: separate step properties (`[][A]_v`) from temporal properties, and skip
        // unported INSTANCE refinement properties with a clear comment.
        let mut step_props = Vec::new();
        let mut props = Vec::new();
        for p in &self.cfg.properties {
            if let Some(def) = self.defs.get(p.as_str())
                && matches!(def.body.kind, ExprKind::ModuleRef { .. })
            {
                out.push_str(&format!(
                    "    // TODO(migrate): refinement property `{p}` (INSTANCE Spec)\n"
                ));
                continue;
            }
            if let Some(sp) = self.op_names.get(p) {
                if self.env.ops.get(p).is_some_and(|s| s.is_step_prop) {
                    step_props.push(format!("State::{sp}"));
                } else {
                    props.push(format!("State::{sp}"));
                }
            }
        }
        if !step_props.is_empty() {
            out.push_str(&format!("    step_properties = [{}];\n", step_props.join(", ")));
        }
        if !props.is_empty() {
            out.push_str(&format!("    properties = [{}];\n", props.join(", ")));
        }

        // Symmetry.
        if let Some(sym_name) = &self.cfg.symmetry
            && let Some(def) = self.defs.get(sym_name.as_str())
        {
            let syms = extract_symmetry_types(&def.body, self.env);
            if !syms.is_empty() {
                out.push_str(&format!("    symmetry = [{}];\n", syms.join(", ")));
            }
        }

        // View.
        if let Some(v) = &self.cfg.view
            && let Some(sp) = self.op_names.get(v)
        {
            out.push_str(&format!("    view = State::{sp};\n"));
        }

        // Deadlock.
        if let Some(false) = self.cfg.check_deadlock {
            out.push_str("    deadlock = false;\n");
        }

        out.push_str("}\n");
    }

    fn emit_fairness(&mut self, f: &FairnessSpec) -> String {
        let kw = if f.strong { "strongly_fair" } else { "weakly_fair" };
        if f.binders.is_empty()
            && let ExprKind::Ident(n) = &f.action.kind
            && let Some(sp) = self.op_names.get(n)
        {
            return format!("{kw}(State::{sp})");
        }
        let mut scope = Scope::new(true);
        if f.binders.is_empty() {
            let act = self.emit_action_expr(&f.action, &scope).replace("self.", "st.");
            format!("{kw}(fn(st: State) {{ {act} }})")
        } else {
            let bs = self.emit_binders_into(&f.binders, &Scope::new(false), &mut scope);
            let act = self.emit_action_expr(&f.action, &scope).replace("self.", "st.");
            format!("all {bs} {{ {kw}(fn(st: State) {{ {act} }}) }}")
        }
    }
}

fn bind_pat_into(pat: &BoundPat, scope: &mut Scope) -> String {
    match pat {
        BoundPat::Ident(n) => {
            let sp = to_snake(n);
            scope.locals.insert(n.clone(), sp.clone());
            sp
        }
        BoundPat::Tuple(ns) => {
            let ps: Vec<String> = ns
                .iter()
                .map(|n| {
                    let sp = to_snake(n);
                    scope.locals.insert(n.clone(), sp.clone());
                    sp
                })
                .collect();
            format!("({})", ps.join(", "))
        }
    }
}

fn bind_pat_typed(pat: &BoundPat, ty: &Ty, scope: &mut Scope) -> String {
    match pat {
        BoundPat::Ident(n) => {
            let sp = to_snake(n);
            scope.locals.insert(n.clone(), sp.clone());
            scope.local_tys.insert(n.clone(), ty.clone());
            sp
        }
        BoundPat::Tuple(ns) => {
            let ps: Vec<String> = ns
                .iter()
                .enumerate()
                .map(|(i, n)| {
                    let sp = to_snake(n);
                    scope.locals.insert(n.clone(), sp.clone());
                    if let Ty::Tuple(ts) = ty
                        && let Some(t) = ts.get(i)
                    {
                        scope.local_tys.insert(n.clone(), t.clone());
                    }
                    sp
                })
                .collect();
            format!("({})", ps.join(", "))
        }
    }
}

fn topo_sort_primed_assigns(assigns: &[(String, Expr)]) -> Vec<(String, Expr)> {
    let mut result = Vec::with_capacity(assigns.len());
    let mut emitted: HashSet<String> = HashSet::new();
    let mut remaining: Vec<(String, Expr)> = assigns.to_vec();

    while !remaining.is_empty() {
        let mut progressed = false;
        let mut i = 0;
        while i < remaining.len() {
            let mut deps = HashSet::new();
            primed_refs(&remaining[i].1, &mut deps);
            deps.remove(&remaining[i].0);
            let pending_dep =
                deps.iter().any(|d| remaining.iter().any(|(v, _)| v == d) && !emitted.contains(d));
            if !pending_dep {
                let item = remaining.remove(i);
                emitted.insert(item.0.clone());
                result.push(item);
                progressed = true;
            } else {
                i += 1;
            }
        }
        if !progressed {
            // Cycle fallback: emit in original order.
            result.extend(remaining);
            break;
        }
    }
    result
}

fn wrap_recv(rendered: &str, expr: &Expr) -> String {
    if (matches!(
        expr.kind,
        ExprKind::Infix(..) | ExprKind::Prefix(..) | ExprKind::If { .. } | ExprKind::Case { .. }
    ) || rendered.contains(".."))
        && !rendered.starts_with('(')
        && !rendered.starts_with('{')
    {
        format!("({rendered})")
    } else {
        rendered.to_string()
    }
}

fn is_comparison_expr(expr: &Expr) -> bool {
    matches!(
        &expr.kind,
        ExprKind::Infix(
            InfixOp::Eq
                | InfixOp::Neq
                | InfixOp::Lt
                | InfixOp::Le
                | InfixOp::Gt
                | InfixOp::Ge
                | InfixOp::In
                | InfixOp::NotIn
                | InfixOp::SubsetEq,
            _,
            _
        )
    )
}

fn flatten_cart_prod<'a>(expr: &'a Expr, out: &mut Vec<&'a Expr>) {
    if let ExprKind::Infix(InfixOp::CartProd, a, b) = &expr.kind {
        flatten_cart_prod(a, out);
        flatten_cart_prod(b, out);
    } else {
        out.push(expr);
    }
}

fn collect_referenced_ops(expr: &Expr, defs: &HashMap<String, &OpDef>, out: &mut HashSet<String>) {
    if let ExprKind::ModuleRef { prefix, op } = &expr.kind {
        if let Some(sub) = crate::infer::resolve_subexpr_ref(prefix, op, defs) {
            collect_referenced_ops(sub, defs, out);
        }
        return;
    }
    free_idents(expr, out);
    // Also traverse nested ModuleRef inside expressions.
    walk_module_refs(expr, defs, out);
}

fn walk_module_refs(expr: &Expr, defs: &HashMap<String, &OpDef>, out: &mut HashSet<String>) {
    match &expr.kind {
        ExprKind::ModuleRef { prefix, op } => {
            if let Some(sub) = crate::infer::resolve_subexpr_ref(prefix, op, defs) {
                collect_referenced_ops(sub, defs, out);
            }
        }
        ExprKind::Prefix(_, e) | ExprKind::Postfix(_, e) | ExprKind::FieldAccess(e, _) => {
            walk_module_refs(e, defs, out);
        }
        ExprKind::Infix(_, a, b) => {
            walk_module_refs(a, defs, out);
            walk_module_refs(b, defs, out);
        }
        ExprKind::ConjList(xs)
        | ExprKind::DisjList(xs)
        | ExprKind::SetLit(xs)
        | ExprKind::TupleLit(xs) => {
            for x in xs {
                walk_module_refs(x, defs, out);
            }
        }
        ExprKind::Apply { callee, args } => {
            walk_module_refs(callee, defs, out);
            for a in args {
                walk_module_refs(a, defs, out);
            }
        }
        ExprKind::Quant { bounds, body, .. } => {
            for b in bounds {
                walk_module_refs(&b.domain, defs, out);
            }
            walk_module_refs(body, defs, out);
        }
        ExprKind::If { cond, then_br, else_br } => {
            walk_module_refs(cond, defs, out);
            walk_module_refs(then_br, defs, out);
            walk_module_refs(else_br, defs, out);
        }
        ExprKind::Let { defs: ldefs, body } => {
            for d in ldefs {
                walk_module_refs(&d.body, defs, out);
            }
            walk_module_refs(body, defs, out);
        }
        _ => {}
    }
}

fn expr_may_be_negative(expr: &Expr) -> bool {
    match &expr.kind {
        ExprKind::Int(n) => *n < 0,
        ExprKind::Prefix(PrefixOp::Neg, _) => true,
        ExprKind::Infix(InfixOp::Sub, _, _) => true,
        ExprKind::Infix(_, a, b) => expr_may_be_negative(a) || expr_may_be_negative(b),
        ExprKind::If { then_br, else_br, .. } => {
            expr_may_be_negative(then_br) || expr_may_be_negative(else_br)
        }
        _ => false,
    }
}

fn needs_unary_parens(expr: &Expr) -> bool {
    matches!(expr.kind, ExprKind::Infix(..) | ExprKind::ConjList(_) | ExprKind::DisjList(_))
}

fn prec(op: &InfixOp) -> u8 {
    match op {
        InfixOp::LeadsTo => 1,
        InfixOp::Implies => 2,
        InfixOp::Iff => 3,
        InfixOp::Or => 4,
        InfixOp::And => 5,
        InfixOp::Eq
        | InfixOp::Neq
        | InfixOp::Lt
        | InfixOp::Le
        | InfixOp::Gt
        | InfixOp::Ge
        | InfixOp::In
        | InfixOp::NotIn
        | InfixOp::SubsetEq => 6,
        InfixOp::Cup | InfixOp::Cap | InfixOp::SetMinus => 7,
        InfixOp::Range => 8,
        InfixOp::Add | InfixOp::Sub | InfixOp::Concat => 9,
        InfixOp::Mul | InfixOp::Div | InfixOp::Mod => 10,
        _ => 11,
    }
}
