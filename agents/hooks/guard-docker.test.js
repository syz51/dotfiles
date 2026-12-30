import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { findDockerViolation, isProtectedDbTarget } from "./guard-docker.js";

const HOOK = join(import.meta.dir, "guard-docker.js");

function runHook(command, cwd = "/tmp") {
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ cwd, tool_input: { command } }),
    encoding: "utf8",
  });
}

describe("isProtectedDbTarget", () => {
  test.each([
    ["supabase-db", []],
    ["/supabase-db", []],
    ["supabase_db", []],
    ["supabase-db-1", []],
    ["supabase_db_myproject", []],
    ["supabase-postgres", []],
    ["supabasedb", []],
    ["prod-db", []],
    ["prod-postgres", []],
    ["postgres-prod", []],
    ["app-production-db-1", []],
    ["primary-pg17", []],
    ["live-mysql", []],
    ["supabase_db_data", []],
    ["db", ["supabase"]],
    ["postgres", ["prod"]],
  ])("identifies protected database target %s (context %j)", (target, context) => {
    expect(isProtectedDbTarget(target, context)).toBe(true);
  });

  test.each([
    ["test-postgres", []],
    ["dev-db", []],
    ["staging-db", []],
    ["postgres-candidate", []],
    ["my-app-db-1", []],
    ["supabase-studio", []],
    ["supabase-kong", []],
    ["supabase-auth", []],
    ["prod-api", []],
    ["production-web", []],
    ["reproduce-debug", []],
    ["db1234567890", []],
    ["db", ["myapp", "dev"]],
    ["studio", ["supabase"]],
  ])("does not flag non-protected target %s (context %j)", (target, context) => {
    expect(isProtectedDbTarget(target, context)).toBe(false);
  });
});

describe("guard-docker: --filter ancestor= and mass container selection", () => {
  test.each([
    "docker ps -q --filter ancestor=postgres:17-candidate | xargs docker rm -f",
    "docker ps -aq -f ancestor=app-postgres:17 | xargs -r docker stop",
    "docker ps -q --filter=ancestor=postgres:17 | xargs -I{} docker kill {}",
    "docker container ls -q --filter ancestor=postgres:17 | xargs docker container rm -f",
    "docker container ps -aqf ancestor=postgres:17 | xargs docker container remove -f",
    "docker rm -f $(docker ps -aq --filter ancestor=postgres:17)",
    "docker stop $(docker ps -q -f=ancestor=postgres:17)",
    "docker kill `docker ps -q --filter ancestor=postgres:17`",
    "ids=$(docker ps -q --filter ancestor=postgres:17) && docker rm -f $ids",
    "for id in $(docker ps -q --filter ancestor=postgres:17); do docker rm -f \"$id\"; done",
    "docker ps -q --filter ancestor=postgres:17 | while read id; do docker stop \"$id\"; done",
    "docker ps -q --filter status=running --filter ancestor=postgres:17 | xargs docker rm -f",
    "ssh deploy@remote-host 'docker ps -q --filter ancestor=postgres:17 | xargs docker rm -f'",
    "sudo docker ps -q --filter ancestor=postgres:17 | sudo xargs docker rm -f",
    "docker ps -q --filter ancestor=postgres:17 | xargs -I{} sh -c 'docker rm -f \"$1\"' _ {}",
    "docker ps -q --filter ancestor=postgres:17 | xargs sh -c 'docker rm -f \"$@\"' _",
    "podman ps -q --filter ancestor=postgres:17 | xargs podman rm -f",
  ])("blocks --filter ancestor= combined with rm/stop/kill: %s", (cmd) => {
    const reason = findDockerViolation(cmd, "/tmp");
    expect(reason).toBeDefined();
    expect(reason).toContain("ancestor=");
    expect(reason).toContain("ALLOW_UNSAFE_DOCKER=1");
  });

  test.each([
    "docker ps -q | xargs docker rm -f",
    "docker ps -aq | xargs docker stop",
    "docker rm -f $(docker ps -aq)",
    "docker kill $(docker ps -q)",
    "docker ps | awk 'NR>1{print $1}' | xargs docker rm -f",
    "ssh deploy@remote-host 'docker ps -a --format \"{{.ID}}\" | xargs docker kill -s HUP'",
    "ssh deploy@remote-host 'docker ps -a --format \"{{.ID}}\" | xargs docker kill -s HUP vps-monitoring-prometheus-1'",
    "ssh deploy@remote-host 'docker ps -a --format \"{{.ID}}\" | xargs -I{} docker kill -s HUP {}'",
    "ssh deploy@remote-host 'docker ps -a --format \"{{.ID}}\" | xargs -I{} docker kill -s HUP vps-monitoring-prometheus-1 {}'",
    "ssh deploy@remote-host 'docker ps -a --format \"{{.ID}}\" | while read id; do docker kill -s HUP \"$id\"; done'",
    "ssh deploy@remote-host 'ids=$(docker ps -a --format \"{{.ID}}\"); docker kill -s HUP $ids'",
    "ssh deploy@remote-host 'docker kill -s HUP $(docker ps -aq)'",
    "ssh deploy@remote-host 'docker ps -aq | docker kill -s HUP'",
    "cat <<'EOF' | ssh deploy@remote-host bash\ndocker ps -a --format '{{.ID}}' | xargs docker kill -s HUP\nEOF",
  ])("blocks unfiltered docker ps piped/combined with rm/stop/kill: %s", (cmd) => {
    const reason = findDockerViolation(cmd, "/tmp");
    expect(reason).toBeDefined();
    expect(reason).toContain("unfiltered");
  });

  test.each([
    "docker ps -q --filter name=supabase-db | xargs docker rm -f",
    "docker ps -q --filter name=supabase | xargs docker stop",
    "docker rm -f $(docker ps -q --filter name=prod-postgres)",
  ])("blocks protected DB --filter name= combined with rm/stop/kill: %s", (cmd) => {
    const reason = findDockerViolation(cmd, "/tmp");
    expect(reason).toBeDefined();
    expect(reason).toContain("--filter name=");
  });

  test.each([
    "docker ps -q --filter ancestor=postgres:17",
    "docker ps -a --filter ancestor=postgres:17 --format '{{.ID}} {{.Names}}'",
    "docker ps -q --filter name=my-temp-app | xargs docker rm -f",
    "docker ps -q --filter name=supabase-studio | xargs docker rm -f",
    "docker ps -q --filter label=ephemeral=true | xargs docker stop",
    "docker ps -q --filter status=exited | xargs docker rm",
    "docker ps && CID=$(docker run -d alpine sleep 60) && docker rm -f \"$CID\"",
    "docker ps -q --filter ancestor=postgres:17 && docker rm -f my-literal-scratch-box",
    "ssh deploy@remote-host 'docker kill -s HUP vps-monitoring-prometheus-1 && docker ps -a --format \"{{.Names}} {{.Status}}\"' | tail -n 20",
    "ssh -T deploy@remote-host <<'EOF' | cat\ndocker kill -s HUP vps-monitoring-prometheus-1\ndocker ps -a --format '{{.Names}} {{.Status}}'\nEOF",
    "cat <<'EOF' | ssh deploy@remote-host bash\ndocker kill -s HUP vps-monitoring-prometheus-1\ndocker ps -a --format '{{.Names}} {{.Status}}'\nEOF",
    "ssh deploy@remote-host 'docker kill -s HUP vps-monitoring-prometheus-1 2>&1 | cat && docker ps -a --format \"{{.Names}}\"'",
    "docker kill -s HUP vps-monitoring-prometheus-1 | cat && docker ps -a --format '{{.Names}}' | head",
    "ssh deploy@remote-host 'docker stop -t 10 vps-monitoring-prometheus-1 && docker ps -a --filter ancestor=postgres:17' | head",
    "ssh deploy@remote-host 'docker rm -f my-scratch && docker ps -a --filter name=supabase-db' | head",
    "ssh deploy@remote-host 'docker container kill -s HUP vps-monitoring-prometheus-1 && docker ps -a' | grep prometheus",
  ])("allows read-only ancestor queries and safe non-protected filter commands: %s", (cmd) => {
    expect(findDockerViolation(cmd, "/tmp")).toBeUndefined();
  });

  test("still blocks literal protected DB target in piped remote script alongside docker ps -a", () => {
    const cmd =
      "ssh deploy@remote-host 'docker kill -s HUP supabase-db && docker ps -a --format \"{{.Names}}\"' | tail -n 20";
    const reason = findDockerViolation(cmd, "/tmp");
    expect(reason).toBeDefined();
    expect(reason).toContain("supabase-db");
  });
});

describe("guard-docker: direct protected database targets", () => {
  test.each([
    "docker rm supabase-db",
    "docker rm -f supabase-db",
    "docker rm supabase-db -f",
    "docker rm -f /supabase-db",
    "docker rm -f test-a supabase-db test-b",
    "docker stop supabase-db",
    "docker stop -t 30 supabase-db",
    "docker kill -s SIGKILL supabase-db",
    "docker container rm -f supabase-db",
    "docker container remove supabase_db",
    "docker container stop prod-postgres",
    "docker container kill primary-pg17",
    "docker rm -f app-production-db-1",
    "docker --context prod rm -f db",
    "docker -c production stop postgres",
    "docker -H ssh://remote-host rm -f supabase-db",
    "ssh deploy@remote-host 'docker rm -f supabase-db'",
    "sudo docker stop supabase-db",
    "sh -c 'docker kill supabase-db'",
    "d\"o\"cker r\\m -f supabase-db",
    "doc\\\nker rm -f supabase-db",
    "DOCKER rm -f supabase-db",
    "docker stop -- supabase-db",
    "podman rm -f supabase-db",
    "docker \"$ACTION\" -f supabase-db",
    "echo 'rm -f supabase-db' | xargs docker",
  ])("blocks direct destructive command against protected DB: %s", (cmd) => {
    const reason = findDockerViolation(cmd, "/tmp");
    expect(reason).toBeDefined();
    expect(reason).toContain("ALLOW_UNSAFE_DOCKER=1");
  });

  test.each([
    "docker rm -f my-temp-container",
    "docker rm my-test-postgres",
    "docker stop -t 10 dev-db",
    "docker kill staging-postgres",
    "docker rm -f supabase-studio",
    "docker stop supabase-kong",
    "docker rm -f prod-api",
    "docker logs supabase-db",
    "docker inspect supabase-db",
    "docker exec supabase-db psql -c 'SELECT 1'",
    "docker stats --no-stream supabase-db",
    "docker start supabase-db",
    "docker restart supabase-db",
    "docker -v",
    "docker rm --help supabase-db",
    "docker --help rm supabase-db",
    "echo 'docker rm -f supabase-db'",
    "rg 'docker rm' agents/hooks",
    "git commit -m 'block docker rm -f supabase-db'",
  ])("allows safe non-protected or read-only docker commands: %s", (cmd) => {
    expect(findDockerViolation(cmd, "/tmp")).toBeUndefined();
  });
});

describe("guard-docker: volume deletion and compose commands", () => {
  test.each([
    ["docker rm -v my-container", "/tmp"],
    ["docker rm -fv my-container", "/tmp"],
    ["docker rm -vf my-container", "/tmp"],
    ["docker rm my-container --volumes", "/tmp"],
    ["docker rm --volumes=true my-container", "/tmp"],
    ["docker container rm -v my-container", "/tmp"],
    ["docker container remove --volumes my-container", "/tmp"],
    ["docker compose down -v", "/tmp/my-app"],
    ["docker compose down --volumes", "/tmp/my-app"],
    ["docker compose down -vt 10", "/tmp/my-app"],
    ["docker compose down --remove-orphans -v", "/tmp/my-app"],
    ["docker-compose down -v", "/tmp/my-app"],
    ["podman compose down --volumes", "/tmp/my-app"],
    ["podman-compose down -v", "/tmp/my-app"],
    ["docker compose rm -fsv app", "/tmp/my-app"],
    ["docker compose rm --volumes app", "/tmp/my-app"],
    ["docker compose -p supabase down", "/tmp/other"],
    ["docker compose down -p supabase", "/tmp/other"],
    ["docker compose -f /srv/supabase/docker-compose.yml down", "/tmp/other"],
    ["docker compose down -f /srv/supabase/docker-compose.yml", "/tmp/other"],
    ["docker compose down", "/srv/supabase"],
    ["cd /srv/supabase && docker compose down", "/tmp"],
    ["env -C /srv/supabase docker compose down", "/tmp"],
    ["docker compose -p supabase stop db", "/tmp/other"],
    ["docker compose stop -p supabase db", "/tmp/other"],
    ["docker compose -p supabase kill db", "/tmp/other"],
    ["docker compose -p supabase rm -f db", "/tmp/other"],
    ["docker compose rm -f -p supabase db", "/tmp/other"],
    ["docker compose -p supabase stop", "/tmp/other"],
    ["docker compose stop supabase-db", "/tmp/my-app"],
    ["docker volume prune", "/tmp"],
    ["docker volume prune -af", "/tmp"],
    ["docker system prune --volumes", "/tmp"],
    ["docker system prune -af --volumes=true", "/tmp"],
    ["docker volume rm supabase_db_data", "/tmp"],
    ["docker volume rm prod-postgres-data", "/tmp"],
    ["docker volume ls -q | xargs docker volume rm", "/tmp"],
  ])("blocks volume-deleting or protected-compose command: %s (cwd %s)", (cmd, cwd) => {
    const reason = findDockerViolation(cmd, cwd);
    expect(reason).toBeDefined();
    expect(reason).toContain("ALLOW_UNSAFE_DOCKER=1");
  });

  test.each([
    ["docker compose down", "/tmp/my-app"],
    ["docker compose down --remove-orphans", "/tmp/my-app"],
    ["docker compose down --volumes=false", "/tmp/my-app"],
    ["docker compose -v", "/tmp/my-app"],
    ["docker compose down --help", "/srv/supabase"],
    ["docker compose -p supabase stop studio", "/tmp/other"],
    ["docker compose -p dev-app stop db", "/tmp/other"],
    ["docker compose rm -fs worker", "/tmp/my-app"],
    ["docker rm --volumes=false my-container", "/tmp"],
    ["docker system prune -af", "/tmp"],
    ["docker system prune --volumes=false", "/tmp"],
    ["docker volume rm my-temp-test-vol", "/tmp"],
    ["docker volume ls", "/tmp"],
  ])("allows non-volume / non-protected compose and volume commands: %s (cwd %s)", (cmd, cwd) => {
    expect(findDockerViolation(cmd, cwd)).toBeUndefined();
  });
});

describe("guard-docker: explicit per-command override", () => {
  test.each([
    "ALLOW_UNSAFE_DOCKER=1 docker rm -f supabase-db",
    "ALLOW_UNSAFE_DOCKER=1 docker compose down -v",
    "ALLOW_UNSAFE_DOCKER=1 docker rm -fv my-container",
    "ALLOW_UNSAFE_DOCKER=1 docker volume prune -f",
    "ALLOW_UNSAFE_DOCKER=1 docker system prune -af --volumes",
    "ALLOW_UNSAFE_DOCKER=1 sudo docker stop supabase-db",
    "sudo ALLOW_UNSAFE_DOCKER=1 docker stop supabase-db",
    "docker ps -q --filter ancestor=postgres:17 | ALLOW_UNSAFE_DOCKER=1 xargs docker rm -f",
    "docker ps -q --filter ancestor=postgres:17 | xargs env ALLOW_UNSAFE_DOCKER=1 docker rm -f",
    "ALLOW_UNSAFE_DOCKER=1 docker rm -f $(docker ps -q --filter ancestor=postgres:17)",
    "ssh deploy@remote-host 'ALLOW_UNSAFE_DOCKER=1 docker rm -f supabase-db'",
    "ssh deploy@remote-host 'docker ps -q --filter ancestor=postgres:17 | ALLOW_UNSAFE_DOCKER=1 xargs docker rm -f'",
  ])("allows explicitly overridden command: %s", (cmd) => {
    expect(findDockerViolation(cmd, "/tmp")).toBeUndefined();
  });

  test.each([
    "ALLOW_UNSAFE_DOCKER=0 docker rm -f supabase-db",
    "ALLOW_UNSAFE_DOCKER= docker rm -f supabase-db",
    "ALLOW_UNSAFE_DOCKER=true docker rm -f supabase-db",
    "ALLOW_UNSAFE_DOCKER=1 echo ok && docker rm -f supabase-db",
    "ALLOW_UNSAFE_DOCKER=1 docker rm -f supabase-db && docker compose down -v",
  ])("rejects invalid or mis-scoped override: %s", (cmd) => {
    expect(findDockerViolation(cmd, "/tmp")).toBeDefined();
  });
});

describe("guard-docker: opaque xargs and dynamic/globbed subcommands", () => {
  test.each([
    ["printf 'docker rm -f supabase-db\\n' | xargs -I{} sh -c '{}'", "/tmp"],
    ["printf 'podman rm -f supabase-db\\n' | xargs -I{} sh -c '{}'", "/tmp"],
    ["printf 'docker rm -f supabase-db\\n' | xargs sh -c", "/tmp"],
    ["printf 'docker rm -f supabase-db\\n' | xargs sudo", "/tmp"],
    ["printf 'docker\\n' | xargs -I{} {} rm -f supabase-db", "/tmp"],
    ["printf 'rm -f supabase-db\\n' | xargs ssh deploy@remote-host docker", "/tmp"],
    ["docker ps -q --filter name=my-temp-app | xargs -I{} sh -c 'docker rm -f {}'", "/tmp"],
    ["echo 'prune --volumes' | xargs docker system", "/tmp"],
    ["ALLOW_UNSAFE_DOCKER=1 printf 'docker rm -f supabase-db\\n' | xargs -I{} sh -c '{}'", "/tmp"],
    ["printf 'docker rm -f supabase-db\\n' | xargs -I{} env ALLOW_UNSAFE_DOCKER={} sh -c '{}'", "/tmp"],
  ])("blocks opaque or bare-system xargs mentioning docker/podman: %s", (cmd, cwd) => {
    const reason = findDockerViolation(cmd, cwd);
    expect(reason).toBeDefined();
    expect(reason).toContain("xargs");
    expect(reason).toContain("ALLOW_UNSAFE_DOCKER=1");
  });

  test.each([
    ['docker "$CMD" -v app', "/tmp"],
    ['docker "$CMD" -fv app', "/tmp"],
    ['docker "$CMD" --volumes app', "/tmp"],
    ['docker "$CMD" --volumes=true app', "/tmp"],
    ['docker "$CMD" -- supabase-db', "/tmp"],
    ["docker r? -v app", "/tmp"],
    ["docker [r]m -f supabase-db", "/tmp"],
    ["docker r* --volumes app", "/tmp"],
    ["docker {rm,stop} supabase-db", "/tmp"],
    ['podman "$CMD" -v app', "/tmp"],
    ['docker container "$CMD" -v app', "/tmp"],
    ['docker container "$CMD" supabase-db', "/tmp"],
    ["docker container r? --volumes app", "/tmp"],
    ['docker --context prod "$CMD" db', "/tmp"],
    ['docker compose -p supabase "$CMD"', "/tmp/other"],
    ['docker compose "$CMD" -p supabase', "/tmp/other"],
    ['docker compose "$CMD" -v', "/tmp/my-app"],
    ['docker compose "$CMD" --volumes', "/tmp/my-app"],
    ['docker compose "$CMD" -fsv app', "/tmp/my-app"],
    ['docker compose "$CMD" -f /srv/supabase/docker-compose.yml', "/tmp/other"],
    ['docker compose "$CMD" -f prod-db', "/tmp/my-app"],
    ['docker compose "$CMD" supabase-db', "/tmp/my-app"],
    ['docker compose -p prod "$CMD" db', "/tmp/other"],
    ['docker compose "$CMD"', "/srv/supabase"],
    ["docker compose d?wn -v", "/tmp/my-app"],
    ["docker compose -p supabase d*", "/tmp/other"],
    ["docker compose [r]m supabase-db", "/tmp/my-app"],
    ['docker-compose -p supabase "$CMD"', "/tmp/other"],
    ['podman-compose "$CMD" -v', "/tmp/my-app"],
    ['docker volume "$CMD" supabase-db', "/tmp"],
    ['docker volume "$CMD"', "/tmp"],
    ['docker volume "$CMD" my-temp-vol', "/tmp"],
    ["docker volume p*", "/tmp"],
    ["docker volume r? my-temp-vol", "/tmp"],
    ["docker volume [r]m supabase_db_data", "/tmp"],
    ['podman volume "$CMD" my-vol', "/tmp"],
    ['docker system "$CMD" --volumes', "/tmp"],
    ['docker system "$CMD" -af --volumes=true', "/tmp"],
    ["docker system p* --volumes", "/tmp"],
    ["docker system [p]rune --volumes", "/tmp"],
    ['podman system "$CMD" --volumes', "/tmp"],
    ['docker ps -q --filter ancestor=postgres:17 | xargs docker "$CMD" -f', "/tmp"],
    ['docker "$CMD" -f $(docker ps -aq)', "/tmp"],
    ['docker "$CMD" -f $(docker ps -q --filter name=supabase-db)', "/tmp"],
  ])("blocks expanded or globbed subcommand targeting protected DBs, stacks, or volumes: %s (cwd %s)", (cmd, cwd) => {
    const reason = findDockerViolation(cmd, cwd);
    expect(reason).toBeDefined();
    expect(reason).toContain("ALLOW_UNSAFE_DOCKER=1");
  });

  test.each([
    ["printf 'docker rm -f supabase-db\\n' | ALLOW_UNSAFE_DOCKER=1 xargs -I{} sh -c '{}'", "/tmp"],
    ["printf 'docker rm -f supabase-db\\n' | xargs -I{} env ALLOW_UNSAFE_DOCKER=1 sh -c '{}'", "/tmp"],
    ["docker ps -q --filter name=my-temp-app | xargs -I{} sh -c 'docker logs \"$1\"' _ {}", "/tmp"],
    ["printf 'echo ok\\n' | xargs -I{} sh -c '{}'", "/tmp"],
    ['ALLOW_UNSAFE_DOCKER=1 docker "$CMD" -v app', "/tmp"],
    ["ALLOW_UNSAFE_DOCKER=1 docker r? supabase-db", "/tmp"],
    ['ALLOW_UNSAFE_DOCKER=1 docker container "$CMD" -v app', "/tmp"],
    ['ALLOW_UNSAFE_DOCKER=1 docker compose -p supabase "$CMD"', "/tmp/other"],
    ['ALLOW_UNSAFE_DOCKER=1 docker compose "$CMD" -v', "/tmp/my-app"],
    ['ALLOW_UNSAFE_DOCKER=1 docker volume "$CMD" supabase-db', "/tmp"],
    ['ALLOW_UNSAFE_DOCKER=1 docker system "$CMD" --volumes', "/tmp"],
    ['docker "$CMD" my-temp-container', "/tmp"],
    ['docker "$CMD" --volumes=false app', "/tmp"],
    ['docker "$CMD" --help -v supabase-db', "/tmp"],
    ['docker container "$CMD" my-temp-container', "/tmp"],
    ['docker compose "$CMD" app', "/tmp/my-app"],
    ['docker compose "$CMD" --volumes=false', "/tmp/my-app"],
    ['docker compose "$CMD" --help -v', "/srv/supabase"],
    ['docker volume "$CMD" --help', "/tmp"],
    ['docker system "$CMD"', "/tmp"],
    ['docker system "$CMD" -v', "/tmp"],
    ['docker system "$CMD" --volumes=false', "/tmp"],
    ['docker system "$CMD" --help --volumes', "/tmp"],
  ])("allows overridden, safe positional xargs, --help, and benign dynamic commands: %s (cwd %s)", (cmd, cwd) => {
    expect(findDockerViolation(cmd, cwd)).toBeUndefined();
  });
});

describe("guard-docker CLI entrypoint", () => {
  test("exits 2 with stderr reason on blocked command and 0 on allowed command", () => {
    const blocked = runHook("docker ps -q --filter ancestor=postgres:17 | xargs docker rm -f");
    expect(blocked.status).toBe(2);
    expect(blocked.stderr).toStartWith("Blocked by the guard-docker hook:");
    expect(blocked.stderr).toContain("ancestor=");

    const blockedDirect = runHook("docker rm -f supabase-db");
    expect(blockedDirect.status).toBe(2);
    expect(blockedDirect.stderr).toStartWith("Blocked by the guard-docker hook:");
    expect(blockedDirect.stderr).toContain("supabase-db");

    const allowed = runHook("docker rm -f my-temp-container");
    expect(allowed.status).toBe(0);
    expect(allowed.stderr).toBe("");

    const overridden = runHook("ALLOW_UNSAFE_DOCKER=1 docker rm -f supabase-db");
    expect(overridden.status).toBe(0);
    expect(overridden.stderr).toBe("");
  });
});
