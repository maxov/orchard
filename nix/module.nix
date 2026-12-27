self:
{
  lib,
  pkgs,
  config,
  ...
}:
let
  inherit (lib)
    mkOption
    types
    mapAttrs
    mapAttrs'
    nameValuePair
    optional
    optionalAttrs
    ;
  cfg = config.services.orchard;
  gh = cfg.github;
  web = cfg.dashboard;
  apps = cfg.apps;
  enabled = builtins.attrNames apps;
  withGitHub = lib.any (a: !(lib.hasPrefix "file:" a.repo)) (builtins.attrValues apps);
  opt = type: default: mkOption { inherit type default; };
  nullOpt = t: opt (types.nullOr t) null;
  domain = types.strMatching "([a-z0-9][a-z0-9-]*[.])+[a-z]{2,}";
  secret = types.strMatching "/[A-Za-z0-9_./-]+";
  taskName = types.strMatching "[a-z][a-z0-9-]{0,31}";
  job = types.submodule {
    options = {
      credentials = opt (types.attrsOf secret) { };
      environment = opt (types.attrsOf types.singleLineStr) { };
      onFailure = opt (types.listOf (types.strMatching "[a-zA-Z0-9_@.-]+[.]service")) [ ];
      maxTimeout = opt (types.ints.between 1 86400) 600;
      allowOutbound = opt types.bool false;
    };
  };
  app = types.submodule (
    { name, config, ... }:
    {
      options = {
        repo = mkOption {
          type = types.strMatching "([a-zA-Z0-9_-][a-zA-Z0-9_-]*/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*|file:///[-a-zA-Z0-9_./]+)";
        };
        branch = opt (types.strMatching "[a-zA-Z0-9_][a-zA-Z0-9_./-]*") "main";
        package = opt (types.strMatching "[a-zA-Z_][a-zA-Z0-9_-]*([.][a-zA-Z_][a-zA-Z0-9_-]*)*") "default";
        executable = opt (types.strMatching "[a-zA-Z0-9_][a-zA-Z0-9_+.-]*") name;
        target = opt (types.strMatching "[a-zA-Z0-9_-]+") "production";
        githubChecks = opt types.bool false;
        runtimeService = nullOpt (types.strMatching "[a-z][a-z0-9-]*");
        runtimeCommand = mkOption {
          type = types.nullOr (types.strMatching "[a-zA-Z0-9_][a-zA-Z0-9_.+-]*");
          default = null;
          description = "First argument that starts the custom runtime. By default runtimePackage only runs verified releases.";
        };
        runtimePackage = mkOption {
          type = types.package;
          readOnly = true;
          description = "Package for an existing service module that shares its executable with companion jobs.";
          default =
            let
              run = "${config.launcher}/bin/orchard-run";
            in
            pkgs.writeShellScriptBin config.executable ''
              ${lib.optionalString (config.runtimeCommand != null) ''
                if [[ "''${1:-}" == "${config.runtimeCommand}" ]]; then
                  exec ${run} --candidate -- "$@"
                fi
              ''}
              exec ${run} -- "$@"
            '';
        };
        environment = opt (types.attrsOf types.singleLineStr) { };
        environmentFile = nullOpt secret;
        credentials = opt (types.attrsOf secret) { };
        jobs = opt (types.attrsOf job) { };
        commands = opt (types.listOf taskName) [ ];
        beforeDeploy = nullOpt (types.nonEmptyListOf types.singleLineStr);
        storage = {
          directory = opt (types.nullOr (types.strMatching "/var/lib/[a-zA-Z0-9_][a-zA-Z0-9_.-]*")) (
            if config.storage.user == null then null else "/var/lib/${config.storage.user}"
          );
          user = nullOpt (types.strMatching "[a-z][a-z0-9-]*");
          requiredFiles = opt (types.listOf (types.strMatching "[a-zA-Z0-9_][a-zA-Z0-9_.-]*")) [ ];
        };
        port = opt (types.nullOr types.port) (
          if config.domain == null then
            null
          else
            20000
            + lib.mod (lib.fromHexString (builtins.substring 0 6 (builtins.hashString "sha256" name))) 10000
        );
        domain = nullOpt domain;
        proxyExtraConfig = opt types.lines "";
        healthCheck = nullOpt (types.strMatching "/[^[:space:]]*");
        healthTimeout = opt (types.ints.between 3 300) 20;
        deploymentStrategy = opt (types.enum [
          "restart"
          "blue-green"
        ]) "restart";
        bluePort = nullOpt types.port;
        greenPort = nullOpt types.port;
        drainTimeout = opt (types.ints.between 1 300) 30;
        memoryMax = opt (types.strMatching "([1-9][0-9]*[KMGT]?|infinity)") "1G";
        cpuQuota = opt types.ints.positive 100;
        allowOutbound = opt types.bool false;
        launcher = mkOption {
          type = types.package;
          readOnly = true;
          default = pkgs.writeShellScriptBin "orchard-run" ''
            set -eu
            if (( EUID == 0 )); then echo "Refusing to run as root" >&2; exit 1; fi
            bin=/var/lib/orchard-releases/${name}/current
            if [[ ''${1:-} == --candidate ]]; then
              shift
              candidate=/run/orchard-candidates/${name}/candidate
              if [[ -L "$candidate" ]]; then bin=$candidate; fi
              if [[ ! -L "$bin" ]]; then exit 0; fi
            fi
            if [[ ''${1:-} == -- ]]; then shift; fi
            exec "$bin" "$@"
          '';
        };
      };
    }
  );
  unit = n: a: if a.runtimeService == null then "orchard-app-${n}" else a.runtimeService;
  identity = n: a: if a.storage.user == null then unit n a else a.storage.user;
  group =
    n: a:
    if a.runtimeService == null then
      identity n a
    else
      config.systemd.services.${unit n a}.serviceConfig.Group or "root";
  plain = lib.filterAttrs (_: a: a.runtimeService == null) apps;
  routed = lib.filterAttrs (_: a: a.deploymentStrategy == "blue-green") plain;
  slotPorts =
    a:
    let
      base = if a.port == null then 0 else a.port;
    in
    {
      blue = if a.bluePort == null then base + 1 else a.bluePort;
      green = if a.greenPort == null then base + 2 else a.greenPort;
    };
  slots = [
    "blue"
    "green"
  ];
  slotUnit = n: slot: "orchard-${slot}-${n}";
  names = [
    "orchard-web"
    "orchard-hooks"
  ]
  ++ lib.concatMap (
    n:
    [
      "og-${n}"
      "ob-${n}"
    ]
    ++ optional (plain ? ${n} && apps.${n}.storage.user == null) "orchard-app-${n}"
    ++ optional (routed ? ${n}) "or-${n}"
  ) enabled;
  manifest = pkgs.writeText "orchard.json" (
    builtins.toJSON {
      apps = lib.mapAttrsToList (n: a: {
        name = n;
        unit = "${unit n a}.service";
        policy = {
          custom = a.runtimeService != null;
          inherit (a)
            commands
            beforeDeploy
            memoryMax
            cpuQuota
            ;
          credentials = builtins.attrNames a.credentials;
          jobs = mapAttrs (_: j: {
            credentials = builtins.attrNames j.credentials;
            inherit (j) maxTimeout allowOutbound;
          }) a.jobs;
        };
        slotPorts = if routed ? ${n} then slotPorts a else null;
        inherit (a)
          repo
          branch
          package
          executable
          port
          domain
          healthCheck
          healthTimeout
          deploymentStrategy
          drainTimeout
          target
          githubChecks
          ;
      }) apps;
      appId = if withGitHub then gh.appId else 0;
      webPort = web.port;
      hookPort = gh.port;
      origin = if web.enable && web.domain != null then "https://${web.domain}" else null;
      oauth = if web.oauth == null then null else { inherit (web.oauth) clientId allowedUserIds; };
      interval = cfg.reconcileSeconds;
    }
  );
  harden = {
    NoNewPrivileges = true;
    CapabilityBoundingSet = "";
    ProtectSystem = "strict";
    ProtectHome = true;
    PrivateTmp = true;
    PrivateDevices = true;
    ProtectProc = "invisible";
    ProtectKernelModules = true;
    ProtectControlGroups = true;
    ProtectKernelLogs = true;
    ProtectKernelTunables = true;
    RestrictSUIDSGID = true;
    RestrictNamespaces = true;
    RestrictAddressFamilies = [
      "AF_UNIX"
      "AF_INET"
      "AF_INET6"
    ];
    SystemCallArchitectures = "native";
    SystemCallErrorNumber = "EPERM";
    InaccessiblePaths = [
      "-/run/secrets"
      "-/nix/var/nix/daemon-socket"
    ];
    UMask = "0077";
    TasksMax = 256;
    LimitCORE = 0;
  };
  sandbox =
    n: a: outbound:
    let
      user = identity n a;
    in
    harden
    // {
      User = user;
      Group = user;
      MemoryMax = a.memoryMax;
      CPUQuota = "${toString a.cpuQuota}%";
      SystemCallFilter = [
        "~@mount @reboot @swap @raw-io @privileged"
      ]
      ++ optional (!outbound) "~connect io_uring_setup";
    }
    // (
      if a.storage.directory == null then
        {
          StateDirectory = user;
          StateDirectoryMode = "0700";
          WorkingDirectory = "/var/lib/${user}";
        }
      else
        {
          WorkingDirectory = a.storage.directory;
          ReadWritePaths = [ a.storage.directory ];
        }
    );
  launch =
    n: a: mode: port:
    "${pkgs.nodejs_24}/bin/node ${../src/launch.ts} ${n} ${mode} ${pkgs.coreutils}/bin/timeout ${
      if port == null then "-" else toString port
    } ${lib.concatStringsSep " " a.storage.requiredFiles}";
  load = lib.mapAttrsToList (k: path: "${k}:${path}");
  runtime =
    n: a: slot:
    let
      port = if slot == null then a.port else (slotPorts a).${slot};
    in
    nameValuePair (if slot == null then unit n a else slotUnit n slot) {
      wantedBy = optional (slot == null) "multi-user.target";
      after = [ "network.target" ];
      environment =
        optionalAttrs (port != null) {
          HOST = "127.0.0.1";
          PORT = toString port;
        }
        // a.environment;
      serviceConfig = sandbox n a a.allowOutbound // {
        Type = "exec";
        ExecStart = launch n a (if slot == null then "candidate" else slot) port;
        Restart = "on-failure";
        RestartSec = 4;
        TimeoutStopSec = 20;
        EnvironmentFile = optional (a.environmentFile != null) a.environmentFile;
        LoadCredential = load a.credentials;
      };
    };
  tasks =
    n: a:
    let
      task =
        mode: settings:
        nameValuePair "orchard-task-${n}.${mode}" {
          onFailure = settings.onFailure or [ ];
          environment = a.environment // (settings.environment or { });
          serviceConfig = sandbox n a (settings.allowOutbound or false) // {
            Type = "oneshot";
            ExecStart = launch n a mode null;
            TimeoutStartSec = (settings.maxTimeout or 600) + 10;
            TimeoutStopSec = 15;
            LoadCredential = load (settings.credentials or { });
            StandardOutput = "null";
            StandardError = "null";
          };
        };
    in
    lib.mapAttrsToList (name: j: task "job-${name}" j) a.jobs
    ++ map (name: task "command-${name}" { }) a.commands
    ++ optional (a.beforeDeploy != null) (task "before-deploy" { });
  daemon = mode: {
    wantedBy = [ "multi-user.target" ];
    after = [ "network.target" ];
    serviceConfig = harden // {
      User = "orchard-${mode}";
      Group = "orchard-${mode}";
      ExecStart = "${cfg.package}/bin/orchard-server ${mode} ${manifest}";
      Restart = "always";
      RestartSec = 3;
      MemoryMax = "512M";
    };
  };
  router =
    n: _:
    nameValuePair "orchard-router-${n}" {
      wantedBy = [ "multi-user.target" ];
      before = [ "orchard.service" ];
      serviceConfig = harden // {
        User = "or-${n}";
        Group = "or-${n}";
        RuntimeDirectory = "orchard-router-${n}";
        RuntimeDirectoryMode = "0700";
        ExecStart = "${cfg.package}/bin/orchard-server router ${manifest} ${n}";
        Restart = "always";
        RestartSec = 1;
        MemoryMax = "256M";
      };
    };
  values = k: lib.filter (v: v != null) (map (a: a.${k}) (builtins.attrValues apps));
  vhost =
    host: port: nameValuePair host { extraConfig = "reverse_proxy 127.0.0.1:${toString port}"; };
  appHost =
    _: a:
    if a.proxyExtraConfig == "" then
      vhost a.domain a.port
    else
      nameValuePair a.domain {
        extraConfig = ''
          reverse_proxy 127.0.0.1:${toString a.port} {
            ${a.proxyExtraConfig}
          }
        '';
      };
  exposeHook = withGitHub && gh.webhookDomain != null;
  sharedHost = exposeHook && web.enable && gh.webhookDomain == web.domain;
  hookRoute = ''
    handle /github {
      @nonPost not method POST
      respond @nonPost 404
      reverse_proxy 127.0.0.1:${toString gh.port} {
        header_up -Cookie
        header_up -Authorization
      }
    }
  '';
in
{
  options.services.orchard = {
    enable = lib.mkEnableOption "Orchard";
    package = opt types.package self.packages.${pkgs.stdenv.hostPlatform.system}.server;
    apps = opt (types.attrsOf app) { };
    reconcileSeconds = opt (types.ints.between 10 86400) 300;
    caddy.enable = lib.mkEnableOption "Caddy virtual hosts";
    dashboard = {
      enable = lib.mkEnableOption "private Orchard dashboard";
      port = opt types.port 7979;
      domain = nullOpt domain;
      passwordFile = nullOpt secret;
      oauth = nullOpt (
        types.submodule {
          options = {
            clientId = mkOption { type = types.strMatching "[A-Za-z0-9._-]+"; };
            clientSecretFile = mkOption { type = secret; };
            allowedUserIds = mkOption { type = types.nonEmptyListOf types.ints.positive; };
          };
        }
      );
    };
    github = {
      appId = opt types.ints.unsigned 0;
      privateKeyFile = nullOpt secret;
      webhookSecretFile = nullOpt secret;
      webhookDomain = nullOpt domain;
      port = opt types.port 7980;
    };
  };
  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion =
          !withGitHub || (gh.appId > 0 && gh.privateKeyFile != null && gh.webhookSecretFile != null);
        message = "Configure Orchard GitHub App credentials.";
      }
      {
        assertion =
          !web.enable
          || (
            if web.oauth == null then
              web.passwordFile != null
            else
              web.passwordFile == null
              && web.domain != null
              && lib.all (id: id <= 9007199254740991) web.oauth.allowedUserIds
          );
        message = "Choose dashboard.passwordFile or configure dashboard.oauth with a domain and valid GitHub user IDs.";
      }
      {
        assertion = lib.all (a: a.runtimeCommand == null || a.runtimeService != null) (
          builtins.attrValues apps
        );
        message = "Orchard runtimeCommand requires a custom runtimeService.";
      }
      {
        assertion =
          lib.allUnique (
            values "port"
            ++ optional web.enable web.port
            ++ optional withGitHub gh.port
            ++ lib.concatMap (a: builtins.attrValues (slotPorts a)) (builtins.attrValues routed)
          )
          && lib.allUnique (
            values "domain"
            ++ optional (web.domain != null) web.domain
            ++ optional (gh.webhookDomain != null && !sharedHost) gh.webhookDomain
          )
          && lib.allUnique (
            lib.mapAttrsToList unit apps
            ++ lib.concatMap (n: [ "orchard-router-${n}" ] ++ map (slotUnit n) slots) (
              builtins.attrNames routed
            )
          );
        message = "Orchard needs unique ports and units. Only the dashboard and webhook may share a domain.";
      }
    ]
    ++ lib.mapAttrsToList (
      n: a:
      let
        service = config.systemd.services.${unit n a}.serviceConfig;
      in
      {
        assertion =
          builtins.match "[a-z][a-z0-9-]{0,18}" n != null
          && (
            a.runtimeService == null
            || (
              !(lib.elem (service.User or "root") [
                "root"
                "0"
                ""
              ])
              && !(lib.elem (group n a) [
                "root"
                "0"
                ""
              ])
              && a.environment == { }
              && a.environmentFile == null
              && a.credentials == { }
            )
          )
          && (
            a.runtimeService == null
            || (
              a.jobs == { }
              && a.commands == [ ]
              && a.beforeDeploy == null
              && a.storage.user == null
              && a.storage.directory == null
              && a.storage.requiredFiles == [ ]
            )
          )
          && (
            a.storage.user == null
            || (
              a.storage.directory != null
              && a.storage.user != "root"
              && !(lib.elem a.storage.user names)
              && (config.users.users.${a.storage.user}.isSystemUser or false)
              && (config.users.users.${a.storage.user}.group or null) == a.storage.user
            )
          )
          && lib.allUnique (builtins.attrNames a.jobs ++ a.commands)
          && lib.all (name: taskName.check name && name != "constructor") (
            builtins.attrNames a.jobs ++ a.commands
          )
          && lib.all (
            j:
            lib.all (k: builtins.match "[a-zA-Z_][a-zA-Z0-9_-]*" k != null) (builtins.attrNames j.credentials)
            && lib.all (k: builtins.match "[a-zA-Z_][a-zA-Z0-9_]*" k != null) (builtins.attrNames j.environment)
          ) (builtins.attrValues a.jobs)
          && (a.proxyExtraConfig == "" || (cfg.caddy.enable && a.domain != null))
          && (a.port != null || (a.domain == null && a.healthCheck == null))
          && (
            if a.deploymentStrategy == "blue-green" then
              a.runtimeService == null
              && a.port != null
              && a.healthCheck != null
              && lib.all (p: p >= 1024 && p <= 65535) (builtins.attrValues (slotPorts a))
            else
              a.bluePort == null && a.greenPort == null
          )
          && (a.port == null || (a.port >= 1024 && !(a.environment ? HOST || a.environment ? PORT)))
          && lib.all (key: builtins.match "[A-Za-z_][A-Za-z0-9_]*" key != null) (
            builtins.attrNames a.environment
          )
          && lib.all (k: builtins.match "[a-zA-Z_][a-zA-Z0-9_-]*" k != null) (
            builtins.attrNames a.credentials
          )
          && !(lib.any (v: lib.hasInfix v a.branch) [
            ".."
            "/."
            "//"
            ".lock/"
          ])
          && !(lib.any (v: lib.hasSuffix v a.branch) [
            "/"
            "."
            ".lock"
          ]);
        message = "Invalid application services.orchard.apps.${n}. Check runtime user, group, branch, port and environment.";
      }
    ) apps;
    nix.settings.experimental-features = [
      "nix-command"
      "flakes"
    ];
    environment.systemPackages = [ cfg.package ];
    users.groups = lib.genAttrs (names ++ [ "orchard" ]) (_: { });
    users.users = lib.genAttrs names (n: {
      isSystemUser = true;
      group = n;
      extraGroups = optional (n == "orchard-web") "orchard";
    });
    systemd.tmpfiles.rules = [
      "d /run/orchard 0755 root root -"
      "d /run/orchard-candidates 0755 root root -"
      "d /var/lib/orchard-releases 0755 root root -"
    ]
    ++ lib.concatMap (n: [
      "d /var/lib/og-${n} 2750 og-${n} ob-${n} -"
      "d /var/lib/ob-${n} 0700 ob-${n} ob-${n} -"
      "d /var/lib/orchard-releases/${n} 0750 root ${group n apps.${n}} -"
      "d /run/orchard-candidates/${n} 0750 root ${group n apps.${n}} -"
    ]) enabled;
    systemd.services =
      mapAttrs' (n: a: runtime n a null) (builtins.removeAttrs plain (builtins.attrNames routed))
      // builtins.listToAttrs (
        lib.concatMap (n: map (runtime n routed.${n}) slots) (builtins.attrNames routed)
      )
      // builtins.listToAttrs (lib.concatLists (lib.mapAttrsToList tasks plain))
      // mapAttrs' router routed
      // {
        orchard = {
          wantedBy = [ "multi-user.target" ];
          after = [ "network-online.target" ];
          wants = [ "network-online.target" ];
          path = [
            config.nix.package
            pkgs.git
            pkgs.python3
            pkgs.util-linux
            pkgs.systemd
            pkgs.coreutils
          ];
          environment.SSL_CERT_FILE = "/etc/ssl/certs/ca-bundle.crt";
          serviceConfig = {
            StateDirectory = "orchard";
            StateDirectoryMode = "0700";
            ExecStart = "${pkgs.util-linux}/bin/flock -n -F /var/lib/orchard/controller.lock ${cfg.package}/bin/orchard-server controller ${manifest}";
            ExecStopPost = "${pkgs.util-linux}/bin/flock -n -F /var/lib/orchard/controller.lock ${cfg.package}/bin/orchard-server recover ${manifest}";
            LoadCredential = optional withGitHub "github:${toString gh.privateKeyFile}";
            Restart = "always";
            RestartSec = 3;
            ProtectHome = true;
            NoNewPrivileges = true;
            PrivateTmp = true;
            LimitCORE = 0;
          };
        };
      }
      // optionalAttrs web.enable {
        orchard-web = lib.recursiveUpdate (daemon "web") {
          serviceConfig.StateDirectory = "orchard-web";
          serviceConfig.StateDirectoryMode = "0700";
          serviceConfig.LoadCredential = [
            (
              if web.oauth == null then
                "password:${toString web.passwordFile}"
              else
                "oauth:${web.oauth.clientSecretFile}"
            )
          ];
        };
      }
      // optionalAttrs withGitHub {
        orchard-hooks = lib.recursiveUpdate (daemon "hooks") {
          serviceConfig.LoadCredential = [ "webhook:${toString gh.webhookSecretFile}" ];
        };
      };
    services.caddy = lib.mkIf cfg.caddy.enable {
      enable = true;
      virtualHosts =
        mapAttrs' appHost (lib.filterAttrs (_: a: a.domain != null) apps)
        // optionalAttrs (web.enable && web.domain != null) {
          ${web.domain}.extraConfig =
            lib.optionalString (web.oauth != null) "log_skip /auth/github/callback\n"
            + lib.optionalString sharedHost hookRoute
            + (vhost web.domain web.port).value.extraConfig;
        }
        // optionalAttrs (exposeHook && !sharedHost) {
          ${gh.webhookDomain}.extraConfig = hookRoute + ''
            handle {
              respond 404
            }
          '';
        };
    };
  };
}
