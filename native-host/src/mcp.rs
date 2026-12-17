use serde_json::{json, Value};
use std::io::{self, BufRead, BufReader, Write};

use crate::ipc;

fn tab_prop() -> Value {
    json!({
        "type": "integer",
        "description": "Target tab ID. Omit to use the active tab in the Nara group."
    })
}

fn tool(name: &str, desc: &str, props: Value, required: &[&str]) -> Value {
    let mut all_props = serde_json::Map::new();
    all_props.insert("tabId".to_string(), tab_prop());
    if let Some(obj) = props.as_object() {
        for (k, v) in obj {
            all_props.insert(k.clone(), v.clone());
        }
    }
    json!({
        "name": name,
        "description": desc,
        "inputSchema": {
            "type": "object",
            "properties": all_props,
            "required": required
        }
    })
}

pub fn tools_schema() -> Value {
    json!([
        tool(
            "look",
            "Inspect browser. what: page (visible interactive elements + [eN] refs, default) | all (entire page) | find (search elements by query) | text (page text) | screenshot | sheet (Google Sheets cells: sheet?, range?) | tabs (tabs in Nara group) | console | network (pattern? = regex filter).",
            json!({
                "what": {
                    "type": "string",
                    "enum": ["page", "all", "find", "text", "screenshot", "sheet", "tabs", "console", "network"]
                },
                "query": {"type": "string"},
                "sheet": {"type": "string"},
                "range": {"type": "string"},
                "pattern": {"type": "string"}
            }),
            &[]
        ),
        tool(
            "act",
            "Run sequential browser actions (stops on first error); returns action results + updated page summary. Batch all obvious steps in a single call. Each action needs name + only relevant args: fill {fields:[{label,value}]} fill form by label · click {text | ref | x,y; button?, count?} · type {text; field? | ref?} · key {keys:'Enter' / 'ctrl+a Backspace'} · form_input {field | ref, value} (select/checkbox) · hover {text|ref} · drag {ref|x,y -> to_ref|to_x,to_y} · scroll {direction, amount?} · navigate {url | 'back' | 'forward'} · new_tab {url} · switch_tab / close_tab {tabId} · sheet_write {cell, rows} (Google Sheets, rows = 2D array) · upload_file {ref, paths} · dialog {accept} · javascript {code} · wait {seconds}. Example: actions=[{name:'fill', fields:[{label:'Email', value:'a@b.io'}]}, {name:'click', text:'Submit'}]",
            json!({
                "actions": {
                    "type": "array",
                    "minItems": 1,
                    "items": {
                        "type": "object",
                        "required": ["name"],
                        "properties": {
                            "name": {
                                "type": "string",
                                "enum": [
                                    "fill", "click", "type", "key", "form_input", "hover",
                                    "drag", "scroll", "navigate", "new_tab", "switch_tab",
                                    "close_tab", "sheet_write", "upload_file", "dialog",
                                    "javascript", "wait", "resize_window"
                                ]
                            },
                            "fields": {
                                "type": "array",
                                "items": {
                                    "type": "object",
                                    "required": ["label", "value"],
                                    "properties": {
                                        "label": {"type": "string"},
                                        "value": {"type": "string"}
                                    }
                                }
                            },
                            "text": {"type": "string"},
                            "field": {"type": "string"},
                            "ref": {"type": "string"},
                            "value": {"type": "string"},
                            "keys": {"type": "string"},
                            "url": {"type": "string"},
                            "x": {"type": "number"},
                            "y": {"type": "number"},
                            "button": {"type": "string"},
                            "count": {"type": "integer"},
                            "clear": {"type": "boolean"},
                            "direction": {"type": "string"},
                            "amount": {"type": "integer"},
                            "to_ref": {"type": "string"},
                            "to_x": {"type": "number"},
                            "to_y": {"type": "number"},
                            "cell": {"type": "string"},
                            "rows": {
                                "type": "array",
                                "items": {
                                    "type": "array",
                                    "items": {"type": "string"}
                                }
                            },
                            "paths": {
                                "type": "array",
                                "items": {"type": "string"}
                            },
                            "accept": {"type": "boolean"},
                            "code": {"type": "string"},
                            "seconds": {"type": "number"},
                            "tabId": {"type": "integer"},
                            "width": {"type": "integer"},
                            "height": {"type": "integer"}
                        }
                    }
                }
            }),
            &["actions"]
        )
    ])
}

fn call_browser(name: &str, args: Value) -> Value {
    let (reader, mut writer, token) = match ipc::connect_panel() {
        Ok(conn) => conn,
        Err(e) => {
            return json!({
                "content": [{"type": "text", "text": format!("Not connected to Chrome: {e}")}],
                "isError": true
            });
        }
    };

    let mut payload = json!({
        "name": name,
        "args": args
    });
    if let Some(tok) = token {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("token".to_string(), Value::String(tok));
        }
    }

    let Ok(raw) = serde_json::to_string(&payload) else {
        return json!({
            "content": [{"type": "text", "text": "Invalid payload."}],
            "isError": true
        });
    };

    if writer.write_all(raw.as_bytes()).is_err()
        || writer.write_all(b"\n").is_err()
        || writer.flush().is_err()
    {
        return json!({
            "content": [{"type": "text", "text": "Extension did not respond."}],
            "isError": true
        });
    }

    let mut br = BufReader::new(reader);
    let mut line = String::new();
    match br.read_line(&mut line) {
        Ok(0) | Err(_) => json!({
            "content": [{"type": "text", "text": "Extension did not respond."}],
            "isError": true
        }),
        Ok(_) => serde_json::from_str(line.trim()).unwrap_or_else(|_| {
            json!({
                "content": [{"type": "text", "text": "Invalid extension response."}],
                "isError": true
            })
        }),
    }
}

pub fn run() -> i32 {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut br = BufReader::new(stdin.lock());
    let mut out = stdout.lock();
    let mut line = String::new();

    loop {
        line.clear();
        match br.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(m) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(mid) = m.get("id").filter(|v| !v.is_null()).cloned() else {
            continue;
        };
        let method = m.get("method").and_then(|v| v.as_str()).unwrap_or("");
        let res = match method {
            "initialize" => {
                let pv = m
                    .get("params")
                    .and_then(|p| p.get("protocolVersion"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("2025-06-18");
                json!({
                    "protocolVersion": pv,
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "agy-browser", "version": "0.2.0"}
                })
            }
            "tools/list" => json!({"tools": tools_schema()}),
            "tools/call" => {
                let name = m
                    .get("params")
                    .and_then(|p| p.get("name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let args = m
                    .get("params")
                    .and_then(|p| p.get("arguments"))
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                call_browser(name, args)
            }
            _ => json!({}),
        };

        let resp = json!({
            "jsonrpc": "2.0",
            "id": mid,
            "result": res
        });
        if let Ok(s) = serde_json::to_string(&resp) {
            let _ = out.write_all(s.as_bytes());
            let _ = out.write_all(b"\n");
            let _ = out.flush();
        }
    }
    0
}
