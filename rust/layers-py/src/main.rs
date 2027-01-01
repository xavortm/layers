mod editor;
mod util;
mod workspace;

use layers_core::rpc::{err_resp, ok_resp, run_rpc_loop, RpcRequest, RpcResponse};
use serde_json::json;
use std::env;
use workspace::PythonWorkspace;

fn handle(ws: &mut PythonWorkspace, req: RpcRequest) -> RpcResponse {
    let id = req.id;
    let p = req.params;

    match req.method.as_str() {
        "project_files" => {
            let mut files: Vec<String> = ws.files.values().map(|f| f.abs_path.clone()).collect();
            files.sort();
            ok_resp(id, json!({ "files": files }))
        }
        "notify_file_changed" => {
            let abs_path = p.get("absPath").and_then(|v| v.as_str()).unwrap_or("");
            let new_content = p
                .get("newContent")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            ws.notify_file_changed(abs_path, new_content);
            ok_resp(id, json!({ "ok": true }))
        }
        "reload_config" => {
            ws.scan_all_files();
            ok_resp(id, json!({ "ok": true }))
        }
        "extract_all" => {
            let (syms, edges) = ws.extract_all();
            ok_resp(id, json!({ "symbolsByFile": syms, "edges": edges }))
        }
        "extract_symbols" => {
            let rel_files: Vec<String> = p
                .get("relFiles")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            let res = ws.extract_symbols_for_files(&rel_files);
            ok_resp(id, serde_json::to_value(res).unwrap_or_default())
        }
        "extract_edges" => {
            let rel_files: Vec<String> = p
                .get("relFiles")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            let edges = ws.extract_edges_for_files(&rel_files);
            ok_resp(id, json!({ "edges": edges }))
        }
        "enclosing_scope" => {
            let sym_id = p.get("symbolId").and_then(|v| v.as_str()).unwrap_or("");
            let omit: Vec<String> = p
                .get("omitLocalSymbolIds")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            let scope = ws.extract_enclosing_scope(sym_id, &omit);
            ok_resp(id, json!({ "scope": scope }))
        }
        "find_implementations" => {
            let sym_id = p.get("symbolId").and_then(|v| v.as_str()).unwrap_or("");
            let limit = p.get("limit").and_then(|v| v.as_u64()).unwrap_or(3) as usize;
            let ids = ws.find_implementations(sym_id, limit);
            ok_resp(id, json!({ "ids": ids }))
        }
        "validate_syntax" => {
            let abs_path = p.get("absPath").and_then(|v| v.as_str()).unwrap_or("");
            let content = p.get("content").and_then(|v| v.as_str()).unwrap_or("");
            let res = editor::validate_py_syntax(abs_path, content);
            ok_resp(id, serde_json::to_value(res).unwrap_or_default())
        }
        "plan_import" => {
            let text = p.get("text").and_then(|v| v.as_str()).unwrap_or("");
            let statement = p.get("statement").and_then(|v| v.as_str()).unwrap_or("");
            let res = editor::plan_py_import(text, statement);
            ok_resp(id, serde_json::to_value(res).unwrap_or_default())
        }
        "plan_create" => {
            let abs_path = p.get("absPath").and_then(|v| v.as_str()).unwrap_or("");
            let text = p.get("text").and_then(|v| v.as_str()).unwrap_or("");
            let position = p.get("position").and_then(|v| v.as_str()).unwrap_or("");
            let has_anchor = p.get("hasAnchor").and_then(|v| v.as_bool()).unwrap_or(false);
            let anchor_start = p.get("anchorStart").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let anchor_end = p.get("anchorEnd").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let anchor_col = p.get("anchorColumn").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let code = p.get("code").and_then(|v| v.as_str()).unwrap_or("");
            let res = editor::plan_py_create(
                abs_path,
                text,
                position,
                has_anchor,
                anchor_start,
                anchor_end,
                anchor_col,
                code,
            );
            ok_resp(id, serde_json::to_value(res).unwrap_or_default())
        }
        "auto_imports" => {
            let touched: Vec<String> = p
                .get("touchedAbs")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            let res = editor::compute_auto_imports(ws, &touched);
            ok_resp(id, serde_json::to_value(res).unwrap_or_default())
        }
        "diagnostics" => {
            let abs_files: Vec<String> = p
                .get("absFiles")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            let res = editor::collect_diagnostics(ws, &abs_files);
            ok_resp(id, serde_json::to_value(res).unwrap_or_default())
        }
        "rename" => {
            let sym_id = p.get("symbolId").and_then(|v| v.as_str()).unwrap_or("");
            let new_name = p.get("newName").and_then(|v| v.as_str()).unwrap_or("");
            let res = editor::compute_rename(ws, sym_id, new_name);
            ok_resp(id, serde_json::to_value(res).unwrap_or_default())
        }
        other => err_resp(id, format!("unknown method: {}", other)),
    }
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() < 2 {
        eprintln!("Usage: layers-py <rootDir>");
        std::process::exit(2);
    }

    let mut ws = PythonWorkspace::new(&args[1]);
    run_rpc_loop(|req| handle(&mut ws, req));
}
