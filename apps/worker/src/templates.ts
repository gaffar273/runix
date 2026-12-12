import { createHmac } from "node:crypto";
import { templates } from "@runix/shared/compose";

// Generated once per project. Each credential remains stable across deployments and image updates.
export function templateStack(id: string, secret: string, url: string) {
  const key = (purpose: string) => createHmac("sha512", secret).update(purpose).digest("hex");
  const origin = new URL(url);
  const secure = origin.protocol === "https:";
  const password = key("database").slice(0, 48);
  const check = (command: string) => ({
    test: ["CMD-SHELL", command], interval: "3s", timeout: "3s", retries: 30,
  });
  const healthy = { condition: "service_healthy" };
  switch (id) {
    case "wordpress":
      return {
        db: {
          image: "mariadb:11.4", volumes: ["mysql:/var/lib/mysql"],
          environment: { MARIADB_DATABASE: "wordpress", MARIADB_USER: "wordpress", MARIADB_PASSWORD: password,
            MARIADB_ROOT_PASSWORD: key("root").slice(0, 48) },
          healthcheck: check("healthcheck.sh --connect --innodb_initialized"),
        },
        wordpress: {
          image: "wordpress:6-apache", volumes: ["site:/var/www/html"], depends_on: { db: healthy },
          environment: { WORDPRESS_DB_HOST: "db", WORDPRESS_DB_NAME: "wordpress", WORDPRESS_DB_USER: "wordpress",
            WORDPRESS_DB_PASSWORD: password },
        },
      };
    case "n8n":
      return {
        n8n: {
          image: "docker.n8n.io/n8nio/n8n:2", volumes: ["data:/home/node/.n8n"],
          environment: { N8N_ENCRYPTION_KEY: key("encryption"), N8N_HOST: origin.hostname, N8N_PORT: "5678",
            N8N_PROTOCOL: secure ? "https" : "http", N8N_EDITOR_BASE_URL: url, WEBHOOK_URL: url + "/",
            N8N_PROXY_HOPS: "1", N8N_SECURE_COOKIE: String(secure) },
        },
      };
    case "uptime-kuma":
      return { kuma: { image: "louislam/uptime-kuma:2", volumes: ["data:/app/data"] } };
    case "plausible":
      return {
        plausible_db: {
          image: "postgres:16-alpine", environment: { POSTGRES_PASSWORD: password },
          volumes: ["postgres:/var/lib/postgresql/data"], healthcheck: check("pg_isready -U postgres"),
        },
        plausible_events_db: {
          image: "clickhouse/clickhouse-server:24.12-alpine", volumes: ["events:/var/lib/clickhouse"],
          // ClickHouse's default scheduler alone can exceed the stack's process budget.
          // Persist the limit in config.d so ClickHouse retains it on its first config reload.
          entrypoint: ["sh", "-ec"],
          command: ["echo '<clickhouse><background_schedule_pool_size>16</background_schedule_pool_size></clickhouse>' " +
            "> /etc/clickhouse-server/config.d/runix.xml && exec /entrypoint.sh"],
          environment: { CLICKHOUSE_PASSWORD: password },
          healthcheck: check("wget -qO- http://127.0.0.1:8123/ping"),
        },
        plausible: {
          image: "ghcr.io/plausible/community-edition:v3.2.2",
          depends_on: { plausible_db: healthy, plausible_events_db: healthy },
          volumes: ["data:/var/lib/plausible"],
          command: ["sh", "-c", "/entrypoint.sh db createdb && /entrypoint.sh db migrate && /entrypoint.sh run"],
          environment: { BASE_URL: url, SECRET_KEY_BASE: key("secret"), TMPDIR: "/var/lib/plausible/tmp",
            DATABASE_URL: `postgres://postgres:${password}@plausible_db:5432/plausible_db`,
            CLICKHOUSE_DATABASE_URL: `http://default:${password}@plausible_events_db:8123/plausible_events_db` },
        },
      };
    default: throw new Error("Unknown app template. Choose " + templates.map(t => t.id).join(", "));
  }
}
