{
  self,
  nixpkgs,
  system,
}:
let
  example = nixpkgs.lib.nixosSystem {
    inherit system;
    modules = [
      self.nixosModules.default
      (
        { config, ... }:
        {
          system.stateVersion = "26.05";
          boot.loader.grub.enable = false;
          fileSystems."/" = {
            device = "/dev/vda";
            fsType = "ext4";
          };
          users.groups.archive = { };
          users.users.archive = {
            isSystemUser = true;
            group = "archive";
          };
          users.groups.catalog = { };
          users.users.catalog = {
            isSystemUser = true;
            group = "catalog";
          };
          systemd.services.catalog.serviceConfig = {
            User = "catalog";
            Group = "catalog";
            ExecStart = "${config.services.orchard.apps.records.runtimePackage}/bin/ledger serve";
          };
          services.orchard = {
            enable = true;
            caddy.enable = true;
            dashboard = {
              enable = true;
              domain = "orchard.example.org";
              oauth = {
                clientId = "example";
                clientSecretFile = "/run/keys/sign-in";
                allowedUserIds = [ 12345 ];
              };
            };
            github = {
              appId = 123;
              webhookDomain = "hook.example.org";
              privateKeyFile = "/run/keys/app";
              webhookSecretFile = "/run/keys/hook";
            };
            apps = {
              records = {
                runtimeService = "catalog";
                runtimeCommand = "serve";
                executable = "ledger";
                repo = "sample/records";
                port = 8081;
                healthCheck = "/";
              };
              notes = {
                repo = "sample/notes";
                githubChecks = true;
                domain = "notes.example.org";
                port = 4320;
                credentials.key = "/run/keys/notes";
                jobs.offsite = {
                  onFailure = [ "backup-alert.service" ];
                  credentials.upload-key = "/run/keys/upload";
                  allowOutbound = true;
                };
                commands = [ "backup" ];
                beforeDeploy = [ "backup" ];
                storage.requiredFiles = [ "data.sqlite" ];
              };
              simple = {
                repo = "sample/simple";
                domain = "simple.example.org";
                storage.user = "archive";
                proxyExtraConfig = "header_up X-Forwarded-Proto https";
              };
              probe = {
                repo = "sample/probe";
                port = 8800;
                deploymentStrategy = "blue-green";
                healthCheck = "/health";
              };
            };
          };
        }
      )
    ];
  };
  cfg = example.config;
  shared =
    (example.extendModules {
      modules = [
        {
          services.orchard.github.webhookDomain = nixpkgs.lib.mkForce "orchard.example.org";
        }
      ];
    }).config;
  sharedHosts = shared.services.caddy.virtualHosts;
  route = sharedHosts."orchard.example.org".extraConfig;
  dedicated = cfg.services.caddy.virtualHosts."hook.example.org".extraConfig;
  units = cfg.systemd.services;
  pkgs = nixpkgs.legacyPackages.${system};
in
assert units.orchard-app-simple.serviceConfig.WorkingDirectory == "/var/lib/archive";
assert units.orchard-app-simple.serviceConfig.User == "archive";
assert nixpkgs.lib.hasInfix "header_up X-Forwarded-Proto https"
  cfg.services.caddy.virtualHosts."simple.example.org".extraConfig;
assert cfg.services.orchard.apps.notes.githubChecks;
assert !cfg.services.orchard.apps.records.githubChecks;
assert !(units ? orchard-app-records);
assert units.catalog.serviceConfig.User == "catalog";
assert cfg.services.orchard.apps.notes.runtimeCommand == null;
assert units.orchard-web.serviceConfig.User == "orchard-web";
assert units.orchard-web.serviceConfig.StateDirectory == "orchard-web";
assert units.orchard-web.serviceConfig.StateDirectoryMode == "0700";
assert units.orchard-web.serviceConfig.UMask == "0077";
assert units.orchard-web.serviceConfig.LoadCredential == [ "oauth:/run/keys/sign-in" ];
assert nixpkgs.lib.hasInfix "log_skip /auth/github/callback"
  cfg.services.caddy.virtualHosts."orchard.example.org".extraConfig;
assert units.orchard-hooks.serviceConfig.User == "orchard-hooks";
assert units.orchard-app-notes.serviceConfig.User == "orchard-app-notes";
assert units.orchard-app-notes.serviceConfig.LoadCredential == [ "key:/run/keys/notes" ];
assert
  units."orchard-task-notes.job-offsite".serviceConfig.LoadCredential
  == [ "upload-key:/run/keys/upload" ];
assert units."orchard-task-notes.job-offsite".onFailure == [ "backup-alert.service" ];
assert units."orchard-task-notes.command-backup".serviceConfig.LoadCredential == [ ];
assert units."orchard-task-notes.before-deploy".serviceConfig.User == "orchard-app-notes";
assert !(units ? orchard-app-probe);
assert units.orchard-blue-probe.environment.PORT == "8801";
assert units.orchard-green-probe.environment.PORT == "8802";
assert units.orchard-router-probe.serviceConfig.User == "or-probe";
assert builtins.length (builtins.attrNames cfg.services.caddy.virtualHosts) == 4;
assert nixpkgs.lib.hasInfix "reverse_proxy 127.0.0.1:7980" dedicated;
assert !(nixpkgs.lib.hasInfix "127.0.0.1:7979" dedicated);
assert
  builtins.attrNames sharedHosts == [
    "notes.example.org"
    "orchard.example.org"
    "simple.example.org"
  ];
assert nixpkgs.lib.all (s: nixpkgs.lib.hasInfix s route) [
  "log_skip /auth/github/callback"
  "handle /github"
  "not method POST"
  "respond @nonPost 404"
  "reverse_proxy 127.0.0.1:7980"
  "header_up -Cookie"
  "header_up -Authorization"
  "reverse_proxy 127.0.0.1:7979"
];
assert builtins.isString shared.system.build.toplevel.drvPath;
builtins.seq cfg.system.build.toplevel.drvPath (
  pkgs.runCommand "orchard-module-check" { } "touch $out"
)
