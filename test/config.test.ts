import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, ConfigError } from "../src/config.ts";

function withConfig(content: string, fn: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "ranger-config-"));
  const path = join(dir, "ranger.yaml");
  writeFileSync(path, content);
  try {
    fn(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("loadConfig", () => {
  test("a map's claudeSession parses, and a relative path is refused", () => {
    const base = "maps:\n  - repo: acme/widgets\n    root: 1\n    claudeSession:\n";
    withConfig(base + "      settings: ~/map.json\n      skillsDir: /etc/skills\n", path => {
      expect(loadConfig(path, {}).config.maps[0]?.claudeSession).toEqual({ settings: "~/map.json", skillsDir: "/etc/skills" });
    });
    withConfig(base + "      settings: map.json\n", path => {
      expect(() => loadConfig(path, {})).toThrow(ConfigError);
    });
  });

  test("a map's advisoryChecks default empty, parse a list, and a GitLab map refuses them by name (node #528)", () => {
    withConfig("maps:\n  - repo: acme/widgets\n    root: 1\n", path => {
      expect(loadConfig(path, {}).config.maps[0]?.advisoryChecks).toEqual([]);
    });
    withConfig("maps:\n  - repo: acme/widgets\n    root: 1\n    advisoryChecks:\n      - codecov/project\n", path => {
      expect(loadConfig(path, {}).config.maps[0]?.advisoryChecks).toEqual(["codecov/project"]);
    });
    withConfig("maps:\n  - repo: gitlab:gitlab.example.org/team/widgets\n    root: 1\n    advisoryChecks:\n      - codecov/project\n", path => {
      expect(() => loadConfig(path, {})).toThrow(/maps\.0\.advisoryChecks/);
      expect(() => loadConfig(path, {})).toThrow(/GitHub-only/);
    });
  });

  test("bus is optional; defaults stack and loopback URL when enabled", () => {
    const base = "maps:\n  - repo: acme/widgets\n    root: 1\n";
    withConfig(base, path => expect(loadConfig(path, {}).config.bus).toBeUndefined());
    withConfig(base + "bus:\n  principal: jc\n", path => {
      expect(loadConfig(path, {}).config.bus).toEqual({ principal: "jc", stack: "default", url: "nats://127.0.0.1:4222" });
    });
  });

  test("bus requires subject tokens and credentials outside loopback", () => {
    const base = "maps:\n  - repo: acme/widgets\n    root: 1\nbus:\n";
    for (const token of ["", "jc.*", ">", "work.space", "two tokens"]) {
      for (const field of ["principal", "stack"]) {
        withConfig(base + (field === "principal" ? `  principal: ${JSON.stringify(token)}\n` : `  principal: jc\n  stack: ${JSON.stringify(token)}\n`), path => {
          expect(() => loadConfig(path, {})).toThrow(/single NATS subject token/);
        });
      }
    }
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      withConfig(base + `  principal: jc\n  url: nats://${host}:4222\n`, path => {
        expect(loadConfig(path, {}).config.bus?.creds).toBeUndefined();
      });
    }
    for (const host of ["bus.example.org", "192.0.2.10", "localhost.example.org", "[2001:db8::1]"]) {
      withConfig(base + `  principal: jc\n  url: nats://${host}:4222\n`, path => {
        expect(() => loadConfig(path, {})).toThrow(/bus.creds/);
      });
    }
    withConfig(base + "  principal: jc_1\n  stack: work-2\n  url: nats://bus.example.org:4222\n  creds: ~/private/ranger.creds\n", path => {
      expect(loadConfig(path, {}).config.bus?.creds).toBe("~/private/ranger.creds");
    });
    withConfig(base + "  principal: jc\n  url: not-a-url\n", path => {
      expect(() => loadConfig(path, {})).toThrow(ConfigError);
    });
  });

  test("principal scalar stays unchanged; host map and qualified write prefixes parse", () => {
    withConfig('maps:\n  - repo: acme/widgets\n    root: 1\nprincipal:\n  login: jcfischer\n', path => {
      expect(loadConfig(path).config.principal.login).toBe("jcfischer");
    });
    withConfig('maps:\n  - repo: acme/widgets\n    root: 1\nprincipal:\n  login:\n    "github:github.com": jcfischer\n    "gitlab:gitlab.example.org": boss-gl\nauth:\n  writeTokens:\n    "acme/*": GH\n    "github:github.com/acme/": GH_ACME\n    "gitlab:gitlab.example.org/team/": GL\n', path => {
      const cfg = loadConfig(path).config;
      expect(cfg.principal.login).toEqual({ "github:github.com": "jcfischer", "gitlab:gitlab.example.org": "boss-gl" });
      expect(cfg.auth.writeTokens["gitlab:gitlab.example.org/team/"]).toBe("GL");
    });
  });

  test("rejects malformed qualified write prefixes and principal host keys", () => {
    for (const key of ["gitlab:team", "gitlab:https://gitlab.example.org/team/", "github:other.host/acme/", "gitlab:host/team/**"]) {
      withConfig(`maps:\n  - repo: acme/widgets\n    root: 1\nauth:\n  writeTokens:\n    "${key}": WRITE\n`, path => {
        expect(() => loadConfig(path)).toThrow(ConfigError);
      });
    }
    for (const key of ["gitlab", "gitlab:host/team", "github:other.host", "gitlab:https://host", "gitlab:host:443"]) {
      withConfig(`maps:\n  - repo: acme/widgets\n    root: 1\nprincipal:\n  login:\n    "${key}": boss\n`, path => {
        expect(() => loadConfig(path)).toThrow(ConfigError);
      });
    }
  });

  test("refuses credential env names a worker session would inherit", () => {
    const base = "maps:\n  - repo: acme/widgets\n    root: 1\nauth:\n";
    for (const auth of [
      "  writeTokens:\n    \"gitlab:gitlab.example.org/team/\": SOMA_GL_WRITE_TOKEN\n",
      "  writeTokens:\n    \"acme/*\": GIT_WRITE_TOKEN\n",
      "  defaultWriteTokenEnv: CLAUDE_WRITE\n",
      "  readOnlyTokens:\n    \"acme/*\": SAGE_READ_TOKEN\n",
      "  defaultTokenEnv: HOME\n",
    ]) {
      withConfig(base + auth, path => {
        expect(() => loadConfig(path)).toThrow(/would be inherited by worker sessions/);
      });
    }
    withConfig(base + "  writeTokens:\n    \"gitlab:gitlab.example.org/team/\": RANGER_WRITE_GL_TOKEN_GEANT\n", path => {
      expect(loadConfig(path).config.auth.writeTokens["gitlab:gitlab.example.org/team/"]).toBe("RANGER_WRITE_GL_TOKEN_GEANT");
    });
  });

  test("loads Sage App settings and refuses ambiguous owners and relative key paths", () => {
    const base = "maps:\n  - repo: acme/widgets\n    root: 1\nauth:\n  sageApp:\n    appId: 10\n";
    withConfig(base + "    privateKeyFile: /operator/sage.pem\n    installations: {Acme: 20}\n", path => {
      expect(loadConfig(path).config.auth.sageApp).toEqual({ appId: 10, privateKeyFile: "/operator/sage.pem", installations: { Acme: 20 } });
    });
    withConfig(base + "    privateKeyFile: sage.pem\n    installations: {Acme: 20}\n", path => {
      expect(() => loadConfig(path)).toThrow(/absolute path/);
    });
    withConfig(base + "    privateKeyFile: /operator/sage.pem\n    installations: {Acme: 20, acme: 21}\n", path => {
      expect(() => loadConfig(path)).toThrow(/owners must be unique/);
    });
  });

  test("private shadow example substitutes into the current loader without changing authority", () => {
    const template = readFileSync(new URL("../docs/examples/remote-test-private-shadow.yaml", import.meta.url), "utf8");
    const replacements: Record<string, string> = {
      REPLACE_REPO: "acme/widgets",
      REPLACE_MAP_ROOT: "1",
      REPLACE_SSH_CONFIG_ABSOLUTE_PATH: "/example-private/ssh.json",
      REPLACE_STATE_ROOT_ABSOLUTE_PATH: "/example-private/state",
      REPLACE_APPROVED_PROFILE_ID: "reviewed-example-v1",
      REPLACE_COMMITTED_LOCK_FILENAME: "bun.lock",
      REPLACE_DEADLINE_SECONDS: "660",
      REPLACE_REPORT_ROOT_ABSOLUTE_PATH: "/example-private/reports",
    };
    expect(() => withConfig(template, path => loadConfig(path, {}))).toThrow(ConfigError);
    const substituted = template.replace(/REPLACE_[A-Z_]+/g, placeholder => {
      expect(replacements[placeholder]).toBeDefined();
      return replacements[placeholder];
    });
    withConfig(substituted, path => {
      const map = loadConfig(path, {}).config.maps[0];
      expect(map.testBackend).toEqual({
        kind: "shadow", configFile: replacements.REPLACE_SSH_CONFIG_ABSOLUTE_PATH,
        stateRoot: replacements.REPLACE_STATE_ROOT_ABSOLUTE_PATH,
        profileId: replacements.REPLACE_APPROVED_PROFILE_ID,
        lockFile: "bun.lock", deadlineSeconds: 660,
        reportRoot: replacements.REPLACE_REPORT_ROOT_ABSOLUTE_PATH,
      });
      expect(map.walk).toBe("none");
      expect(map.autoMerge).toBe(false);
      expect(map.commands).toEqual({ deployTimeoutMin: 15, probeTimeoutMin: 30, testTimeoutMin: 20 });
    });
  });

  test("commands.testTimeoutMin sets the supervisor test wall clock per map, and must be a positive whole number", () => {
    withConfig("maps:\n  - repo: acme/widgets\n    root: 1\n    commands:\n      test: bun test\n      testTimeoutMin: 45\n", path => {
      expect(loadConfig(path, {}).config.maps[0].commands.testTimeoutMin).toBe(45);
    });
    for (const bad of ["0", "-5", "2.5"]) {
      withConfig(`maps:\n  - repo: acme/widgets\n    root: 1\n    commands:\n      testTimeoutMin: ${bad}\n`, path => {
        expect(() => loadConfig(path, {})).toThrow(ConfigError);
      });
    }
  });

  test("accepts host-qualified read prefixes alongside existing GitHub keys", () => {
    withConfig('maps:\n  - repo: acme/widgets\n    root: 1\nauth:\n  readOnlyTokens:\n    "*": GH\n    "github:github.com/acme/": GH_ACME\n    "gitlab:gitlab.example.org/team/": GL_TEAM\n', path => {
      expect(loadConfig(path).config.auth.readOnlyTokens["gitlab:gitlab.example.org/team/"]).toBe("GL_TEAM");
    });
  });

  test("rejects malformed qualified read prefixes", () => {
    for (const prefix of ["gitlab:team", "gitlab:https://gitlab.example.org/team/", "gitlab:host/../", "gitlab:host:443/team/", "github:other.host/acme/", "gitlab:host/team/**"]) {
      withConfig(`maps:\n  - repo: acme/widgets\n    root: 1\nauth:\n  readOnlyTokens:\n    "${prefix}": RO\n`, path => {
        expect(() => loadConfig(path)).toThrow(ConfigError);
      });
    }
  });
  test("parses a valid config and coerces numeric root", () => {
    withConfig(
      [
        "version: 1",
        "maps:",
        "  - repo: acme/widgets",
        "    root: 1",
        "    walk: full",
        "auth:",
        "  readOnlyTokens:",
        '    "acme/*": RANGER_RO_ACME',
      ].join("\n"),
      (path) => {
        const { config } = loadConfig(path);
        expect(config.maps).toHaveLength(1);
        expect(config.maps[0].repo).toBe("acme/widgets");
        expect(config.maps[0].root).toBe(1);
        expect(config.maps[0].walk).toBe("full");
        expect(config.auth.readOnlyTokens["acme/*"]).toBe("RANGER_RO_ACME");
      },
    );
  });

  test("the daily spawn cap is opt-in: unset means no cap", () => {
    const base = ["version: 1", "maps:", "  - repo: acme/widgets", "    root: 1"];
    withConfig(base.join("\n"), (path) => {
      expect(loadConfig(path).config.workers.spawnCapPerDay).toBe(Number.POSITIVE_INFINITY);
    });
    withConfig([...base, "workers:", "  spawnCapPerDay: 30"].join("\n"), (path) => {
      expect(loadConfig(path).config.workers.spawnCapPerDay).toBe(30);
    });
    withConfig([...base, "workers:", "  spawnCapPerDay: .inf"].join("\n"), (path) => {
      expect(loadConfig(path).config.workers.spawnCapPerDay).toBe(Number.POSITIVE_INFINITY);
    });
    withConfig([...base, "workers:", "  spawnCapPerDay: 2.5"].join("\n"), (path) => {
      expect(() => loadConfig(path)).toThrow(ConfigError);
    });
  });

  test("walk defaults to none", () => {
    withConfig(
      ["version: 1", "maps:", "  - repo: acme/widgets", "    root: 1"].join(
        "\n",
      ),
      (path) => {
        expect(loadConfig(path).config.maps[0].walk).toBe("none");
      },
    );
  });

  test("parses optional per-map discord escalation surface", () => {
    withConfig(
      [
        "version: 1",
        "maps:",
        "  - repo: acme/widgets",
        "    root: 1",
        "    discord:",
        "      tokenEnv: RANGER_DISCORD_TOKEN",
        '      channelId: "1234567890123456789"',
      ].join("\n"),
      (path) => {
        const map = loadConfig(path).config.maps[0];
        expect(map.discord?.tokenEnv).toBe("RANGER_DISCORD_TOKEN");
        expect(map.discord?.channelId).toBe("1234567890123456789");
      },
    );
  });

  test("discord without tokenEnv → ConfigError", () => {
    withConfig(
      [
        "version: 1",
        "maps:",
        "  - repo: acme/widgets",
        "    root: 1",
        "    discord:",
        '      channelId: "123"',
      ].join("\n"),
      (path) => {
        expect(() => loadConfig(path)).toThrow(ConfigError);
      },
    );
  });

  test("invalid root type → ConfigError", () => {
    withConfig(
      [
        "version: 1",
        "maps:",
        "  - repo: acme/widgets",
        "    root: not-a-number",
        "    walk: none",
      ].join("\n"),
      (path) => {
        expect(() => loadConfig(path)).toThrow(ConfigError);
      },
    );
  });

  test("substrates.codex: a model name with a space or a quote, or an unknown effort → ConfigError (node #60)", () => {
    const base = ["version: 1", "maps:", "  - repo: acme/widgets", "    root: 1", "substrates:", "  codex:"];
    for (const line of [
      '    model: "gpt 6.1"',
      '    model: "gpt-6.1\\"sol"',
      "    model: \"gpt-6.1'sol\"",
      '    model: "gpt;rm"',
      "    reasoningEffort: xhigh",
    ]) {
      withConfig([...base, line].join("\n"), (path) => {
        expect(() => loadConfig(path)).toThrow(ConfigError);
      });
    }
  });

  test("substrates.pi.reviewEvery still parses but warns that it is ignored", () => {
    const base = ["version: 1", "maps:", "  - repo: acme/widgets", "    root: 1", "substrates:", "  pi:"];
    for (const [value, warned] of [[2, true], [0, false]] as const) {
      withConfig([...base, `    reviewEvery: ${value}`].join("\n"), (path) => {
        const lines: string[] = [];
        loadConfig(path, {}, (line) => lines.push(line));
        expect(lines).toEqual(warned ? [`ranger: substrates.pi.reviewEvery is ignored in ${path}: Pi no longer runs reviews; remove the key`] : []);
      });
    }
  });

  test("substrates.codex: configured model and effort parse (node #60)", () => {
    withConfig(
      [
        "version: 1",
        "maps:",
        "  - repo: acme/widgets",
        "    root: 1",
        "substrates:",
        "  codex:",
        "    model: gpt-5.5-codex",
        "    reasoningEffort: medium",
      ].join("\n"),
      (path) => {
        expect(loadConfig(path).config.substrates.codex).toEqual({
          model: "gpt-5.5-codex",
          reasoningEffort: "medium",
        });
      },
    );
  });

  test("missing file → ConfigError", () => {
    expect(() => loadConfig("/nonexistent/ranger.yaml")).toThrow(ConfigError);
  });

  test("the per-lens sage limit defaults to 1500 s and a configured value passes through (node #613)", () => {
    const base = ["maps:", "  - repo: acme/widgets", "    root: 1"];
    withConfig(base.join("\n"), (path) => {
      expect(loadConfig(path).config.workers.sageLensTimeoutSec).toBe(1500);
    });
    withConfig([...base, "workers:", "  sageLensTimeoutSec: 900"].join("\n"), (path) => {
      expect(loadConfig(path).config.workers.sageLensTimeoutSec).toBe(900);
    });
  });

  test("a per-lens sage limit that does not fit inside ranger's own review wait is refused (node #613)", () => {
    const base = ["maps:", "  - repo: acme/widgets", "    root: 1", "workers:", "  sageLensTimeoutSec:"];
    withConfig([...base, "    2399"].join("\n"), (path) => {
      expect(loadConfig(path).config.workers.sageLensTimeoutSec).toBe(2399);
    });
    for (const seconds of [2400, 3600]) {
      withConfig([...base, `    ${seconds}`].join("\n"), (path) => {
        expect(() => loadConfig(path)).toThrow(/workers\.sageLensTimeoutSec/);
        expect(() => loadConfig(path)).toThrow(/does not fit inside ranger's own wait/);
      });
    }
  });
});

describe("hostBusy and workers.busyLoad (O2)", () => {
  test("busy at the core count by default, at busyLoad when set; a non-positive busyLoad is refused", async () => {
    const { hostBusy } = await import("../src/host-load.ts");
    expect(hostBusy(() => ({ load: 9.9, cores: 10 }))).toBeNull();
    expect(hostBusy(() => ({ load: 10, cores: 10 }))).toBe("the host is busy (load 10.0 on 10 cores)");
    expect(hostBusy(() => ({ load: 19.9, cores: 10 }), 20)).toBeNull();
    expect(hostBusy(() => ({ load: 20, cores: 10 }), 20)).toBe("the host is busy (load 20.0 on 10 cores, busy at 20)");
    const base = ["version: 1", "maps:", "  - repo: acme/widgets", "    root: 1", "workers:"];
    withConfig([...base, "  busyLoad: 20"].join("\n"), (path) => {
      expect(loadConfig(path).config.workers.busyLoad).toBe(20);
    });
    withConfig([...base, "  busyLoad: 0"].join("\n"), (path) => {
      expect(() => loadConfig(path)).toThrow(ConfigError);
    });
  });

  test("workers.laneBusyLoad sets an implement lane's busy load; a lane without one falls back to busyLoad, then the core count (node #312)", async () => {
    const { busyLoadFor } = await import("../src/host-load.ts");
    const base = ["version: 1", "maps:", "  - repo: acme/widgets", "    root: 1", "workers:"];
    withConfig([...base, "  busyLoad: 20", "  laneBusyLoad:", "    headless: 30"].join("\n"), (path) => {
      const { workers } = loadConfig(path).config;
      expect(workers.laneBusyLoad).toEqual({ headless: 30 });
      expect(busyLoadFor(workers, "headless")).toBe(30);
      expect(busyLoadFor(workers, "visual")).toBe(20);
    });
    withConfig([...base, "  laneBusyLoad:", "    visual: 12.5"].join("\n"), (path) => {
      const { workers } = loadConfig(path).config;
      expect(busyLoadFor(workers, "visual")).toBe(12.5);
      expect(busyLoadFor(workers, "headless")).toBeUndefined(); // the core count, as busyAt reads it
    });
    withConfig(base.slice(0, -1).join("\n"), (path) => {
      expect(loadConfig(path).config.workers.laneBusyLoad).toBeUndefined();
    });
    for (const bad of [["    gpu: 30"], ["    headless: 0"], ["    visual: -4"]]) {
      withConfig([...base, "  laneBusyLoad:", ...bad].join("\n"), (path) => {
        expect(() => loadConfig(path)).toThrow(ConfigError);
      });
    }
  });
});

test("fresh planning is optional, GitHub-only and requires an absolute file with an exact pin", () => {
  const repo = "acme/widgets";
  const planning = { file: "/private/evidence", sha256: "a".repeat(64) };
  const config = (repo: string, planning?: object) => JSON.stringify({ maps: [{ repo, root: 1, planning }] });
  withConfig(config(repo), path => expect(loadConfig(path, {}).config.maps[0].planning).toBeUndefined());
  withConfig(config(repo, planning), path => expect(loadConfig(path, {}).config.maps[0].planning).toEqual(planning));
  for (const raw of [
    config(repo, { ...planning, file: "relative" }), config(repo, { ...planning, sha256: "x" }),
    config(repo, { ...planning, bypass: true }), config("gitlab:gitlab.example.org/team/widgets", planning),
  ]) withConfig(raw, path => expect(() => loadConfig(path, {})).toThrow(ConfigError));
});
