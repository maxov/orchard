{ pkgs, self }:
let
  system = pkgs.stdenv.hostPlatform.system;
  flake = pkgs.writeText "fixture.nix" ''
    {
      inputs = {};
      outputs = { self }: {
        packages.${system}.default = builtins.derivation {
          name = "fixture";
          system = "${system}";
          builder = "/bin/sh";
          version = builtins.readFile ./version;
          args = [ "-ec" '''
            test "$version" != broken
            /tools/bin/mkdir -p "$out/bin"
            echo '#!/bin/sh' > "$out/bin/job"
            echo "echo $version >> starts" >> "$out/bin/job"
            if [ "$version" = crash ]; then
              echo 'exit 1' >> "$out/bin/job"
            else
              echo 'exec /run/current-system/sw/bin/sleep infinity' >> "$out/bin/job"
            fi
            /tools/bin/chmod +x "$out/bin/job"
            echo '#!/bin/sh' > "$out/bin/ledger"
            echo 'if [ "$1" = serve ]; then exec '"$out/bin/job"'; fi' >> "$out/bin/ledger"
            echo 'if [ "$1" = fail ]; then exit 1; fi' >> "$out/bin/ledger"
            echo 'if [ "$1" = snapshot ]; then echo "$LABEL:$2" >> snapshots; fi' >> "$out/bin/ledger"
            echo "echo $version" >> "$out/bin/ledger"
            echo 'printf "<%s>\n" "$@"' >> "$out/bin/ledger"
            /tools/bin/chmod +x "$out/bin/ledger"
            echo '#!/bin/sh' > "$out/bin/web"
            echo "exec /run/current-system/sw/bin/python3 /etc/probe.py $version" >> "$out/bin/web"
            /tools/bin/chmod +x "$out/bin/web"
          ''' ];
        };
      };
    }
  '';
in
pkgs.testers.runNixOSTest {
  name = "orchard-lifecycle";
  nodes.machine =
    { config, pkgs, ... }:
    let
      ledger = "${config.services.orchard.apps.records.runtimePackage}/bin/ledger";
    in
    {
      imports = [ self.nixosModules.default ];
      users.users.fixture.isNormalUser = true;
      systemd.services.backup-alert.serviceConfig = {
        Type = "oneshot";
        User = "fixture";
        ExecStart = "${pkgs.coreutils}/bin/touch /home/fixture/alert";
      };
      users.groups.catalog = { };
      users.users.catalog = {
        isSystemUser = true;
        group = "catalog";
      };
      systemd.services.catalog = {
        # Exercise companion commands while the candidate link is already in place.
        preStart = ''
          if ! ${ledger} backup "two words" --candidate >> backups; then
            echo unavailable >> backups
          fi
          if ! ${ledger} --candidate -- serve >> admin; then
            echo unavailable >> admin
          fi
        '';
        serviceConfig = {
          User = "catalog";
          Group = "catalog";
          StateDirectory = "catalog";
          WorkingDirectory = "/var/lib/catalog";
          ExecStart = "${ledger} serve";
        };
      };
      environment.systemPackages = [
        pkgs.git
        pkgs.jq
        pkgs.python3
      ];
      environment.etc."probe.py".text = ''
        import http.server, os, sys
        class Probe(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                version = sys.argv[1]
                self.send_response(503 if version == "crash" else 200)
                self.end_headers()
                self.wfile.write(version.encode())
            def log_message(self, *args):
                pass
        http.server.HTTPServer((os.environ["HOST"], int(os.environ["PORT"])), Probe).serve_forever()
      '';
      environment.etc."traffic.py".text = ''
        import http.client, time
        conn = http.client.HTTPConnection("127.0.0.1", 8300, timeout=3)
        count = 0
        previous = None
        while True:
            conn.request("GET", "/")
            res = conn.getresponse()
            body = res.read().decode()
            assert res.status == 200 and body in ("first", "second"), (res.status, body)
            count += 1
            if body != previous or count % 100 == 0:
                print("served", body, count, flush=True)
            previous = body
            time.sleep(0.05)
      '';
      nix.settings = {
        substituters = pkgs.lib.mkForce [ ];
        sandbox = true;
        extra-sandbox-paths = [ "/tools=${pkgs.coreutils}" ];
      };
      virtualisation.memorySize = 2048;
      services.orchard = {
        enable = true;
        reconcileSeconds = 10;
        apps.job.repo = "file:///var/lib/source";
        apps.records = {
          repo = "file:///var/lib/source";
          executable = "ledger";
          runtimeService = "catalog";
          runtimeCommand = "serve";
        };
        apps.managed = {
          repo = "file:///var/lib/source";
          branch = "managed";
          executable = "ledger";
          jobs.copy.onFailure = [ "backup-alert.service" ];
          commands = [ "backup" ];
          beforeDeploy = [
            "snapshot"
            "before"
          ];
        };
        apps.web = {
          repo = "file:///var/lib/source";
          deploymentStrategy = "blue-green";
          port = 8300;
          healthCheck = "/health";
          healthTimeout = 6;
        };
      };
    };
  testScript = ''
    import shlex

    machine.start()
    machine.wait_for_unit("orchard.service")
    machine.succeed("install -d -m 0755 -o fixture /var/lib/source")

    def source(command):
        machine.succeed(
            "cd /var/lib/source && ${pkgs.util-linux}/bin/setpriv "
            "--reuid=fixture --regid=users --clear-groups --no-new-privs "
            "env HOME=/home/fixture sh -eu -c " + shlex.quote(command)
        )

    source("""
      umask 022
      git init -b main --object-format=sha256 /var/lib/source
      git config user.name Orchard
      git config user.email test@example.org
      cp ${flake} flake.nix
      echo '{"nodes":{"root":{}},"root":"root","version":7}' > flake.lock
      printf first > version
      git add .
      git commit -m first
      git switch -c managed
      cat > orchard.toml <<'TOML'
    version = 1
    [service]
    command = ["serve"]
    credentials = []
    [resources]
    memoryMiB = 1024
    cpuPercent = 100
    [storage]
    persistent = true
    [environment]
    LABEL = "example"
    [jobs.copy]
    command = ["fail"]
    outbound = false
    schedule = "0 0 1 1 *"
    [commands.backup]
    command = ["snapshot", "two words"]
    [deploy]
    beforeDeploy = ["snapshot", "before"]
    TOML
      git add orchard.toml
      git commit -m managed
      git switch main
    """)
    def commit(version):
        source(f"printf {version} > version && git commit -am {version}")
    def wait_for(query, name="job"):
        machine.wait_until_succeeds("echo '{\"v\":1,\"q\":{\"op\":\"list\"}}' | orchard-rpc v1 | jq -e '.data.apps[] | select(.name == \"" + name + "\") | " + query + "'")
    wait_for('.current.message == "managed" and .projecting == null', "managed")
    machine.succeed("echo '{\"v\":1,\"q\":{\"op\":\"policy\",\"name\":\"managed\"}}' | orchard-rpc v1 | jq -e '.data | .memoryMax == \"1G\" and .cpuQuota == 100 and .jobs.copy.allowOutbound == false and .credentials == []'")
    machine.wait_until_succeeds("echo '{\"v\":1,\"q\":{\"op\":\"run\",\"name\":\"managed\",\"task\":\"backup\"}}' | orchard-rpc v1 | jq -e '.data'")
    wait_for('.runs[0].status == "success"', "managed")
    machine.succeed("grep 'example:two words' /var/lib/orchard-app-managed/snapshots")
    machine.wait_until_succeeds("echo '{\"v\":1,\"q\":{\"op\":\"run\",\"name\":\"managed\",\"task\":\"copy\"}}' | orchard-rpc v1 | jq -e '.data'")
    wait_for('.runs[0].status == "failed"', "managed")
    machine.wait_until_succeeds("test -f /home/fixture/alert")
    source("git switch managed && printf updated > version && git commit -am updated && git switch main")
    wait_for('.current.message == "updated"', "managed")
    machine.succeed("grep 'example:before' /var/lib/orchard-app-managed/snapshots")
    wait_for('.current.message == "first"')
    wait_for('.current.message == "first" and .projecting == null', "records")
    wait_for('.current.message == "first" and .slot == "blue"', "web")
    machine.succeed("systemd-run --unit=traffic -p DynamicUser=yes /run/current-system/sw/bin/python3 /etc/traffic.py")
    machine.wait_until_succeeds("journalctl -u traffic | grep 'served first'")
    commit("second")
    wait_for('.current.message == "second"')
    wait_for('.current.message == "second" and .projecting == null', "records")
    assert machine.succeed("cat /var/lib/catalog/starts").splitlines() == ["first", "second"]
    assert machine.succeed("cat /var/lib/catalog/backups").splitlines() == [
        "unavailable", "first", "<backup>", "<two words>", "<--candidate>"
    ]
    assert machine.succeed("cat /var/lib/catalog/admin").splitlines() == [
        "unavailable", "first", "<--candidate>", "<-->", "<serve>"
    ]
    wait_for('.current.message == "second" and .slot == "green" and .projecting == null', "web")
    machine.wait_until_succeeds("journalctl -u traffic | grep 'served second'")
    machine.fail("systemctl is-active orchard-blue-web")
    live_pid = machine.succeed("systemctl show orchard-green-web -p MainPID --value")
    commit("broken")
    wait_for('.history[0].message == "broken" and .history[0].status == "failed"')
    wait_for('.history[0].message == "broken" and .history[0].status == "failed"', "web")
    commit("crash")
    wait_for('.history[0].message == "crash" and .history[0].status == "failed" and .current.message == "second"')
    wait_for('.history[0].message == "crash" and .history[0].status == "failed" and .slot == "green" and .history[0].steps[-1].stage == "discard"', "web")
    machine.succeed("systemctl is-active orchard-green-web")
    machine.fail("systemctl is-active orchard-blue-web")
    machine.succeed("systemctl restart orchard && systemctl is-active orchard-app-job")
    wait_for('.slot == "green" and .recovery == null', "web")
    assert machine.succeed("systemctl show orchard-green-web -p MainPID --value") == live_pid
    machine.wait_until_succeeds("echo '{\"v\":1,\"q\":{\"op\":\"rollback\",\"name\":\"web\"}}' | orchard-rpc v1 | jq -e '.data'")
    wait_for('.current.message == "first" and .slot == "blue" and .hold != null and .projecting == null', "web")
    machine.wait_until_succeeds("systemctl is-active traffic && journalctl -u traffic -o cat | grep '^served ' | tail -1 | grep 'served first'", timeout=15)
    machine.succeed("systemctl is-active traffic && journalctl -u traffic -o cat")
    machine.wait_until_succeeds("echo '{\"v\":1,\"q\":{\"op\":\"rollback\",\"name\":\"job\"}}' | orchard-rpc v1 | jq -e '.data'")
    wait_for('.current.message == "first" and .hold != null')
    machine.succeed("grep second /var/lib/orchard-app-job/starts && test $(tail -1 /var/lib/orchard-app-job/starts) = first")
    machine.succeed("test $(find /nix/var/nix/gcroots/orchard/job -type l | wc -l) = 2")
  '';
}
