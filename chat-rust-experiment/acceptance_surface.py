"""Enumerate reference surface; matched registrations are not behavioral passes."""
import ast
import re
from pathlib import Path


def surface(lab, rustsource, openapi):
    py = lab/"WEB-itinvent/backend/api/v1/chat"
    included = re.findall(r"router\.include_router\((\w+)\.router\)", (py/"__init__.py").read_text("utf-8"))
    source = {}
    for module in included:
        for node in ast.parse((py/f"{module}.py").read_text("utf-8-sig")).body:
            for d in getattr(node,"decorator_list",()):
                if isinstance(d,ast.Call) and isinstance(d.func,ast.Attribute) and ast.unparse(d.func.value)=="router":
                    method=d.func.attr.upper()
                    source[(method, "/api/v1/chat"+ast.literal_eval(d.args[0]))]=f"{module}.py:{d.lineno}"
    registered={(m.upper(),p) for p,methods in openapi["paths"].items() if p.startswith("/api/v1/chat/")
                for m in methods if m in {"get","put","post","patch","delete"}}
    assert registered=={k for k in source if k[0]!="WEBSOCKET"}, "review router mounting or OpenAPI visibility"
    text=rustsource.read_text("utf-8")
    start=text.index("pub fn app(state:")
    router=text[start:text.index(".with_state(state)",start)]
    rust=set()
    parsed=re.findall(r'\.route\(\s*"([^"]+)",\s*((?:\w+\(\w+\)\.?)+),?\s*\)',router)
    assert len(parsed)==router.count(".route("), "unparsed Rust route"
    for path,handlers in parsed:
        for method,handler in re.findall(r"(\w+)\((\w+)\)",handlers):
            rust.add(("WEBSOCKET" if handler=="websocket_handler" else method.upper(),path))
    commands=set()
    for path in (py/"ws.py",lab/"WEB-itinvent/backend/chat/ws_commands.py"):
        commands.update(re.findall(r'message_type == "(chat\.\w+)"',path.read_text("utf-8")))
    rust_commands=set(re.findall(r'"(chat\.\w+)"\s*=>',text))
    return dict(routes=[dict(method=m,path=p,source=source[m,p],rust_registered=(m,p) in rust)
                        for m,p in sorted(source)],
                ws_commands=[dict(command=k,rust_dispatch_arm=k in rust_commands) for k in sorted(commands)])
