"""The in-page agent, server side: links that ask for it, and the script served beside the viewer."""

import json
from urllib.parse import parse_qs, urlsplit

from starlette.testclient import TestClient

from annoquest_server import content_link, load_secret, mk_app
from annoquest_server.__main__ import main

PAGE = "https://share.test/d/one"
VIEWER = "https://site.test/annoquest/"


def test_agent_link_asks_the_viewer_to_frame_the_page_itself(tmp_path):
    secret = load_secret(tmp_path)
    q = parse_qs(urlsplit(content_link(secret, PAGE, viewer=VIEWER, agent=True, group="team")).query)
    assert q["agent"] == ["1"] and q["content"] == [PAGE] and q["g"] == ["team"]
    # Without it, the link is as before: no agent parameter.
    assert "agent" not in parse_qs(urlsplit(content_link(secret, PAGE, viewer=VIEWER)).query)


def test_cli_link_agent(tmp_path, capsys):
    assert main(["--data-dir", str(tmp_path), "link", PAGE, "--agent", "--viewer", VIEWER]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["agent"] is True and "agent=1" in out["link"]


def test_agent_script_is_served_to_any_origin(tmp_path):
    script = tmp_path / "agent.js"
    script.write_text("/* agent */")
    c = TestClient(mk_app(data_dir=tmp_path / "data", viewer=tmp_path / "none.html", agent=script))
    r = c.get("/agent.js", headers={"Origin": "https://share.test"})
    assert r.status_code == 200 and r.text == "/* agent */"
    assert r.headers["content-type"].startswith("text/javascript")
    assert r.headers["access-control-allow-origin"] == "*"
    missing = TestClient(mk_app(data_dir=tmp_path / "data", agent=tmp_path / "missing.js"))
    assert missing.get("/agent.js").status_code == 404
