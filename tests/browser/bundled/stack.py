"""Private DNS and TLS around the unmodified installation path."""

import base64
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "bundled"))
import install

POSTGRES = (
    "postgres:18.7-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5"
)
VECTOR = (
    "pgvector/pgvector:pg18@sha256:63e9cea029fb69c2afb405eadc3e39e40d0619028d7745d203c04fd3352d3f2d"
)
NGINX = (
    "nginx:1.30.4-alpine@sha256:dc5069ad14f19660b141b21236140b91656bf89bbc3e2417c70ae650cd66104c"
)


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def prepare(path, transfer=False):
    small = bool(os.environ.get("BUNDLE_THREE")) and not transfer
    apps = ("iam", "hub", "crm") if small or transfer else install.APPS
    if transfer and not os.environ.get("TRANSFER_CRM"):
        apps = ("iam", "hub")
    names = [app + ".example.invalid" for app in (*apps, "login")]
    cfg = dict(
        admin="admin@example.invalid",
        origins={x: "https://" + x + ".example.invalid" for x in apps},
        issuer="https://login.example.invalid",
        version=os.environ["BUNDLE_VERSION"],
        webPort=port(),
        loginPort=port(),
    )
    if small:
        del cfg["origins"]["crm"]
    if transfer:
        cfg["backupAdmin"] = "backup@example.invalid"
        if "crm" in cfg["origins"]:
            cfg["retainNativeIssuer"] = True
    install.write(path / "config.json", json.dumps(cfg))
    subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=" + names[-1],
            "-addext",
            "subjectAltName=" + ",".join("DNS:" + n for n in names),
            "-keyout",
            str(path / "key.pem"),
            "-out",
            str(path / "ca.crt"),
        ],
        check=True,
    )
    (path / "ca.crt").chmod(0o644)
    proxy = """access_log off;
error_log /dev/null;
resolver 127.0.0.11 valid=1s ipv6=off;
ssl_certificate /ca.crt;
ssl_certificate_key /key.pem;
proxy_set_header Host $http_host;
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Forwarded-Host $http_host;
proxy_set_header X-Forwarded-Proto https;
proxy_buffer_size 32k;
proxy_buffers 8 32k;
"""
    for host in names:
        app = host.split(".")[0]
        address = {"iam": "web:8000", "login": "edge:8080"}.get(app, app + ":3000")
        # Exercise the freshness deadline with logout delivery unavailable.
        proxy += (
            f"server {{ listen 443 ssl; server_name {host}; "
            "location = /api/auth/backchannel-logout { return 503; } "
            f"location / {{set $app {address}; proxy_pass 'http://$app';}} }}\n"
        )
    install.write(path / "tls.conf", proxy)
    ca = f"{path}/ca.crt:/ca.crt:ro"
    services = {
        "mailpit": dict(
            image="axllent/mailpit:v1.34@sha256:1c0beb8db617aa61841cfcbb166529a6c246f606059038e3b0bf08d609fbfb3d",
            ports=["127.0.0.1::8025"],
        ),
        "tlsproxy": dict(
            image=NGINX,
            networks={"default": {"aliases": names}, "callbacks": {"aliases": names}},
            volumes=[
                ca,
                f"{path}/key.pem:/key.pem:ro",
                f"{path}/tls.conf:/etc/nginx/conf.d/default.conf:ro",
            ],
            ports=["127.0.0.1::443"],
        ),
        "web": dict(volumes=[ca], environment={"NODE_EXTRA_CA_CERTS": "/ca.crt"}),
        "provider": dict(volumes=[ca], environment={"SSL_CERT_FILE": "/ca.crt"}),
    }
    # Reserved documentation addresses. Leave ZITADEL's private callback filter enabled.
    callbacks = {
        "ipam": {"config": [{"subnet": "192.0.2." + str(secrets.randbelow(32) * 8) + "/29"}]}
    }
    override = path / "local.json"
    install.write(override, json.dumps(dict(services=services, networks=dict(callbacks=callbacks))))
    save = install.save

    def with_dns(file, values):
        save(file, dict(values, COMPOSE_FILE=values["COMPOSE_FILE"] + ":" + str(override)))

    install.save = with_dns
    compose = install.compose

    def with_proxy(state, *args, **kwargs):
        if args == ("up", "-d", "provider"):
            compose(state, "up", "-d", "tlsproxy", staging=True)
        return compose(state, *args, **kwargs)

    install.compose = with_proxy
    state = path / "state"
    if transfer:
        from transfer_fixture import rehearsal
        rehearsal(path, cfg)
    else:
        install.install(state, path / "config.json")
    if small:
        assert {file.name for file in (state / "clients").iterdir()} == {"hub.env"}
        assert not (state / "keys/operator.pat").exists()
        values = {k:v[1:-1] for k,v in (line.split("=",1) for line in (state / ".env").read_text().splitlines())}
        install.save = save
        # Before any client exists the operator can cancel a misspelled domain.
        bad = "https://crn.example.invalid"
        install.write(state / "app.pending", json.dumps(dict(app="crm", origin=bad)))
        with patch.object(install, "registration_choice", return_value="cancel"):
            install.add_app(state, values, "crm", bad)
        assert not (state / "app.pending").exists()
        assert (state / "registration/crm.pat").is_file()
        # Simulate a lost provider response. No client secret has been saved yet.
        install.write(state / "app.pending", json.dumps(dict(app="crm", origin="https://crm.example.invalid")))
        compose(state, "run", "--rm", "-T", "--no-deps", "identity-setup", "node",
                "--input-type=module", "-", data="""
            import { readFileSync } from "node:fs";
            import { createClient } from "./bundled/clients.mjs";
            import { provider } from "./bundled/provider.mjs";
            const read = ext => readFileSync("/state/registration/crm." + ext, "utf8").trim();
            const api = provider(process.env.ISSUER, read("pat"));
            await createClient(api, JSON.parse(read("json")).slot, "crm", "https://crm.example.invalid");
        """)
        with patch.object(install, "registration_choice", return_value="cancel"):
            try:
                install.add_app(state, values, "crm", "https://crm.example.invalid")
            except subprocess.CalledProcessError:
                assert (state / "app.pending").is_file()
            else:
                raise AssertionError("Abandoned a project with an existing client")
        with patch.object(install, "registration_choice", return_value="add"):
            install.add_app(state, values, "crm", "https://crm.example.invalid")
        assert list((state / "registration").glob("crm.*")) == []
        assert not (state / "app.pending").exists()
        assert values["BUNDLED_APPS"] == "crm,hub"
        assert {file.name for file in (state / "clients").iterdir()} == {"hub.env","crm.env"}
        try:
            install.add_app(state, values, "crm", "https://wrong.example.invalid")
        except ValueError:
            pass
        else:
            raise AssertionError("Replaced a registered app")
        print("Installed IAM and Hub, connected CRM later and rejected replacement.")
    install.compose = compose
    install.save = save
    return state


def clients(state, transfer=False):
    apps = ("hub", "crm") if transfer or os.environ.get("BUNDLE_THREE") else install.APPS[1:]
    if transfer and not os.environ.get("TRANSFER_CRM"):
        apps = ("hub",)
    path = state.parent
    services = {}
    for app in apps:
        password = secrets.token_hex(32)
        db = app + "-db.example.invalid"
        services[db] = dict(
            image=VECTOR if app == "hub" else POSTGRES,
            environment={"POSTGRES_PASSWORD": password},
            tmpfs=["/var/lib/postgresql"],
            healthcheck={
                "test": ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U postgres"],
                "interval": "1s",
                "retries": 45,
            },
        )
        env = dict(
            line.split("=", 1)
            for line in (state / "clients" / (app + ".env")).read_text().splitlines()
        )
        env.update(
            NODE_EXTRA_CA_CERTS="/ca.crt",
            DATABASE_URL=f"postgres://postgres:{password}@{app}-db.example.invalid:5432/postgres",
        )
        key = base64.b64encode(secrets.token_bytes(32)).decode()
        if app == "event":
            env.update(EVENT_LINK_KEY=key, IAM_ORGANIZER_GROUPS="event-organizers")
        else:
            env.update(AUTH_SECRET=secrets.token_hex(32), ENCRYPTION_KEY=key, TRUST_PROXY="true")
        if app == "helpdesk":
            env.update(GROUP_REQUESTERS="helpdesk-requesters", GROUP_OPERATORS="helpdesk-operators")
        services[app] = dict(
            image=os.environ["BUNDLE_" + app.upper()],
            command=["all" if app == "hub" else "web"],
            volumes=[f"{path}/ca.crt:/ca.crt:ro"],
            environment=env,
        )
    extra = path / "apps.json"
    install.write(extra, json.dumps(dict(services=services)))
    file = state / ".env"
    values = {k: v[1:-1] for k, v in (line.split("=", 1) for line in file.read_text().splitlines())}
    values["COMPOSE_FILE"] += ":" + str(extra)
    install.save(file, values)
    run = lambda *a: install.compose(state, *a)
    run("up", "-d", "--wait", *[x for x in services if x.endswith(".invalid")])
    for app in apps:
        run("run", "--rm", "-T", app, "migrate")
    if not transfer:
        run("up", "-d", *apps)


if __name__ == "__main__":
    os.umask(0o077)
    directory = Path(sys.argv[1])
    if sys.argv[2] in ("prepare", "transfer"):
        prepare(directory, sys.argv[2] == "transfer")
    else:
        clients(directory / "state", sys.argv[2] == "hub")
