#!/bin/sh
# test-users-helper.sh — run shiny-users-helper's real commands (adduser,
# chpasswd, usermod, gpasswd, deluser) inside a throwaway Debian, never on
# this system's accounts.
#
# Needs: mmdebstrap and uidmap (newuidmap), a subuid range for this user,
# python3. Runs without root: an unshared user namespace is root inside a
# minimal trixie extracted to a temporary folder; the helper runs chrooted
# there as root (root needs no password) and is driven over its socket.
#
#   scripts/test-users-helper.sh
set -eu

REPO_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
WORK=${WORK:-$(mktemp -d /tmp/users-helper-test.XXXXXX)}
TAR=$WORK/rootfs.tar

( cd "$REPO_DIR" && cargo build -q --release -p shiny-users-helper )
if [ ! -f "$TAR" ]; then
    mmdebstrap --quiet --mode=unshare --variant=minbase --include=adduser,passwd,login trixie "$TAR"
fi

cat > "$WORK/client.py" <<'EOF'
import json, socket, sys
sock, failures = sys.argv[1], []
def ask(o, want):
    s = socket.socket(socket.AF_UNIX); s.connect(sock)
    s.sendall((json.dumps(o) + "\n").encode()); r = json.loads(s.makefile().readline()); s.close()
    ok = r["code"] == want
    print(("ok  " if ok else "FAIL"), o["op"], o.get("user", ""), "->", r["code"], r.get("message", ""))
    if not ok: failures.append(o["op"])
    return r
ask({"op": "create", "user": "anna", "full_name": "Anna Rossi", "password": "anna password", "admin": True}, "success")
ask({"op": "create", "user": "luca", "full_name": "Luca", "password": "luca password"}, "success")
ask({"op": "create", "user": "luca", "password": "luca password"}, "exists")
ask({"op": "set-password", "user": "luca", "password": "another password"}, "success")
ask({"op": "set-name", "user": "luca", "full_name": "Luca Verdi"}, "success")
ask({"op": "set-admin", "user": "luca", "admin": True}, "success")
ask({"op": "set-admin", "user": "anna", "admin": False}, "success")
ask({"op": "set-admin", "user": "luca", "admin": False}, "last_admin")
ask({"op": "set-admin", "user": "anna", "admin": True}, "success")
ask({"op": "delete", "user": "luca", "remove_home": True}, "success")
ask({"op": "create", "user": "marta", "password": "marta password"}, "success")
ask({"op": "delete", "user": "marta"}, "success")
ask({"op": "delete", "user": "root"}, "forbidden")
ask({"op": "create", "user": "sara", "full_name": "Sara", "password": "sara password", "kind": "child", "born": "2016-05", "country": "IT"}, "success")
ask({"op": "create", "user": "nonno", "password": "nonno password", "kind": "child", "born": "1950-01", "country": "IT"}, "invalid_birth")
r = ask({"op": "family-get", "user": "sara"}, "success")
if r["data"]["band"] != "9-12": failures.append("family-get band")
ask({"op": "family-allow", "user": "sara", "what": "minutes", "value": "30"}, "success")
ask({"op": "family-get", "user": "anna"}, "not_child")
users = ask({"op": "list"}, "success")["data"]["users"]
if [(u["name"], u["kind"]) for u in users] != [("anna", "admin"), ("sara", "child")]: failures.append("list")
ask({"op": "delete", "user": "sara", "remove_home": True}, "success")
sys.exit(1 if failures else 0)
EOF

cat > "$WORK/inside.sh" <<EOF
set -eu
cd "$WORK"; rm -rf r; mkdir r
tar -C r --exclude='./dev/*' -xf rootfs.tar
mount --rbind /dev r/dev; mount -t proc proc r/proc
cp "$REPO_DIR/target/release/shiny-users-helper" r/usr/bin/
/usr/sbin/chroot r /usr/sbin/groupadd --system lpadmin
/usr/sbin/chroot r /usr/sbin/groupadd --system audio 2>/dev/null || true
SHINY_USERS_SOCK=/run/users.sock /usr/sbin/chroot r /usr/bin/shiny-users-helper 2> helper.log &
i=0; while [ ! -S r/run/users.sock ]; do sleep 0.1; i=\$((i+1)); [ \$i -lt 100 ] || { echo "no socket"; exit 1; }; done
python3 client.py r/run/users.sock
grep -q '^anna:\\\$y\\\$' r/etc/shadow || { echo "FAIL anna has no password hash"; exit 1; }
grep -q '^sudo:.*anna' r/etc/group || { echo "FAIL anna is not in sudo"; exit 1; }
[ ! -e r/home/luca ] || { echo "FAIL luca's home is still there"; exit 1; }
[ -d r/home/marta ] || { echo "FAIL marta's home was not kept"; exit 1; }
[ ! -e r/etc/liteaura/family/sara.json ] || { echo "FAIL sara's rules are still there"; exit 1; }
grep -q '^lpadmin:.*anna' r/etc/group || { echo "FAIL anna is not in lpadmin"; exit 1; }
echo "all real-command checks passed"
EOF
unshare --map-auto --map-root-user --mount --pid --fork sh "$WORK/inside.sh"
