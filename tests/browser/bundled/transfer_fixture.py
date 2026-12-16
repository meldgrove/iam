"""Rehearse both transfer passes on a disposable native database."""

import json
import subprocess

import install
from transfer import transfer

# Same deterministic Django fixture as core/crypto.test.ts.
KEY = "-_jk8sgrDng2BPvt--55QUpymy0eDpTXuOJZ3JniyM8="
TOKEN = "gAAAAABrAJa6pI4HhAwARTORpj2qDCeiJfkLWwvk4TvqQVmSfE_eXH7mDS32UYcLEAwedybsFFyJ4DRyU6zKofbJv0MDwZCCbKKabSjWZ-5-t_CX85B4GUY="


def rehearsal(path, cfg):
    old_issuer = cfg["issuer"] if cfg.get("retainNativeIssuer") else "https://old.example.invalid"
    subject = "091ab9fd-8e15-4835-8849-28fd06a2aa2a"
    source = path / "source"
    settings = path / "config.json"
    dump = path / "source.dump"
    key = path / "key"
    install.write(key, KEY)
    values = install.prepare(source, cfg)

    def cli(*args, **kwargs):
        return install.compose(source, *args, staging=True, **kwargs)

    try:
        cli("up", "-d", "--wait", "postgres")
        cli("run", "--rm", "--no-deps", "-T", "migrate")
        cli("exec", "-T", "postgres", "psql", "-Xq", "-U", "iam", "-v", "ON_ERROR_STOP=1",
            data=f"""
            INSERT INTO iam_user(id,email,display_name,role,is_active,role_source,oidc_subject,created_at,last_login)
              VALUES (42,'admin@example.invalid','Original','superadmin',true,'local','{subject}',now(),now());
            INSERT INTO iam_staff_revision(policy,links) VALUES
              ('{{"issuer":"{old_issuer}","mode":"local","native":true,
                "clientId":"iam","maxAgeSeconds":900,"directory":null}}',
               '[{{"subject":"{subject}","userId":42,"role":"superadmin"}}]');
            INSERT INTO native_identity(sub,bootstrap_user_id,privileged) VALUES ('{subject}',42,true);
            INSERT INTO native_credential(id,sub,data) VALUES ('b2xkLWtleQ','{subject}','{{}}');
            INSERT INTO native_binding(client,sub,revision) VALUES ('iam','{subject}','previous');
            INSERT INTO native_artifact(model,id,payload,expires_at) VALUES ('Session','old','old',now());
            INSERT INTO iam_session(id,user_id,created_at,expires_at,id_token)
              VALUES ('old',42,now(),now()+interval '1 hour','old');
            INSERT INTO switcher_pairs(id,origin,peer,issuer,proof)
              VALUES ('old','iam','hub','old','old');
            INSERT INTO iam_auditevent(actor_id,actor_label,action,summary,target_type,target_id,details,created_at)
              VALUES (42,'Admin','source.test','Sample history','user','42','{{}}',now());
            INSERT INTO iam_connection(adapter,name,enabled,mode,settings,secret_data,status,status_message,created_at,updated_at)
              VALUES ('test','Original',false,'test','{{}}','{TOKEN}','test','',now(),now());
            """)
        with dump.open("xb") as archive:
            subprocess.run(
                ["docker", "compose", "--env-file", str(source / ".bootstrap"), "exec", "-T",
                 "postgres", "pg_dump", "-Fc", "-U", "iam", "iam"],
                cwd=install.HERE.parent, stdout=archive, check=True,
            )
    finally:
        cli("down", "--volumes")

    plan = path / "plan"
    args = (settings, dump, key)
    try:
        result = transfer(plan, *args)
        assert result["from"]["userId"] == "42" and result["counts"]["encrypted"] == 1
        assert result["counts"]["bindings"] == 1
        assert result["from"]["policy"]["issuer"] == old_issuer and result["to"] == cfg
        assert not (plan / ".env").exists()
        install.compose(plan, "up", "-d", "--wait", "postgres", staging=True)
        for sql in [
            "UPDATE native_binding SET client='other'",
            "UPDATE native_binding SET client='iam', sub='other'",
            f"UPDATE native_binding SET sub='{subject}'; UPDATE native_identity SET privileged=false",
            "UPDATE native_identity SET privileged=true; UPDATE iam_staff_revision SET links='[]'",
        ]:
            install.compose(plan, "exec", "-T", "postgres", "psql", "-Xq", "-U", "iam",
                            "-v", "ON_ERROR_STOP=1", data=sql, staging=True)
            try:
                install.operation(plan, "review", staging=True)
            except subprocess.CalledProcessError:
                continue
            raise AssertionError("Accepted an unverified source")
    finally:
        install.compose(plan, "down", "--volumes", staging=True)

    for name in ("stale", "wrong-key"):
        rejected = path / name
        if name == "stale":
            settings.write_text(json.dumps(dict(cfg, backupAdmin="other@example.invalid")))
        else:
            settings.write_text(json.dumps(cfg))
            key.write_text(values["ENCRYPTION_KEY"])
        try:
            transfer(rejected, *args, result["checksum"] if name == "stale" else None)
        except (ValueError, subprocess.CalledProcessError) as error:
            if name == "stale":
                assert str(error) == "Review differs"
            else:
                assert isinstance(error, subprocess.CalledProcessError) and error.cmd[-1] == "rotate-secrets"
            assert not (rejected / ".env").exists()
            assert not (rejected / "keys/operator.pat").exists()
        else:
            raise AssertionError("Accepted invalid transfer")
        finally:
            install.compose(rejected, "down", "--volumes", staging=True)
    key.write_text(KEY)
    transfer(path / "state", *args, result["checksum"])
    print("Native identity, review checksum and encrypted connection checks passed.")
