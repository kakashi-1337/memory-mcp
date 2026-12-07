import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

export interface Env {
  DB: D1Database;
}

interface EntityRecord {
  name: string;
  entityType: string;
  observations: string[];
  scope: string;
}

interface RelationRecord {
  from: string;
  to: string;
  relationType: string;
}

const text = (t: string, isError = false) => ({
  content: [{ type: "text" as const, text: t }],
  isError,
});

function parseObservations(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

async function ensureSchema(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare(`
      CREATE TABLE IF NOT EXISTS entities (
        name TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL,
        observations TEXT NOT NULL DEFAULT '[]',
        scope TEXT NOT NULL DEFAULT 'global',
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_entities_scope ON entities(scope)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_entities_type ON entities(entity_type)`),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS relations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        from_entity TEXT NOT NULL,
        to_entity TEXT NOT NULL,
        relation_type TEXT NOT NULL,
        UNIQUE(from_entity, to_entity, relation_type)
      )
    `),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_relations_from ON relations(from_entity)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_relations_to ON relations(to_entity)`),
  ]);
}

function rowToEntity(row: any): EntityRecord {
  return {
    name: String(row.name),
    entityType: String(row.entity_type),
    observations: parseObservations(row.observations),
    scope: String(row.scope ?? "global"),
  };
}

function rowToRelation(row: any): RelationRecord {
  return {
    from: String(row.from_entity),
    to: String(row.to_entity),
    relationType: String(row.relation_type),
  };
}

function createServer(env: Env) {
  const server = new McpServer({
    name: "memory-graph-d1-mcp",
    version: "1.0.0",
  });

  // 1. create_entities
  server.tool(
    "create_entities",
    "Create multiple new entities in the knowledge graph (or append observations if entity already exists).",
    {
      entities: z.array(
        z.object({
          name: z.string().min(1).describe("Unique entity name"),
          entityType: z.string().min(1).describe("Type of entity, e.g. 'project', 'person', 'service', 'preference'"),
          observations: z.array(z.string()).default([]).describe("Initial observation strings"),
          scope: z.string().default("global").describe("Optional project/workspace scope, defaults to 'global'"),
        })
      ),
    },
    async ({ entities }) => {
      await ensureSchema(env.DB);
      const created: EntityRecord[] = [];

      for (const item of entities) {
        const name = item.name.trim();
        const scope = (item.scope || "global").trim();
        const existingRow = await env.DB
          .prepare("SELECT name, entity_type, observations, scope FROM entities WHERE name = ?")
          .bind(name)
          .first<any>();

        if (!existingRow) {
          const obs = [...new Set(item.observations.map((o) => o.trim()).filter(Boolean))];
          await env.DB
            .prepare(
              `INSERT INTO entities (name, entity_type, observations, scope, updated_at)
               VALUES (?, ?, ?, ?, datetime('now'))`
            )
            .bind(name, item.entityType.trim(), JSON.stringify(obs), scope)
            .run();

          created.push({ name, entityType: item.entityType.trim(), observations: obs, scope });
        } else {
          const current = rowToEntity(existingRow);
          const mergedObs = [...new Set([...current.observations, ...item.observations.map((o) => o.trim()).filter(Boolean)])];
          await env.DB
            .prepare(
              `UPDATE entities
               SET entity_type = ?, observations = ?, scope = ?, updated_at = datetime('now')
               WHERE name = ?`
            )
            .bind(item.entityType.trim() || current.entityType, JSON.stringify(mergedObs), scope || current.scope, name)
            .run();

          created.push({
            name,
            entityType: item.entityType.trim() || current.entityType,
            observations: mergedObs,
            scope: scope || current.scope,
          });
        }
      }

      return text(JSON.stringify({ created }, null, 2));
    }
  );

  // 2. add_observations
  server.tool(
    "add_observations",
    "Add new observations to existing entities in the knowledge graph.",
    {
      observations: z.array(
        z.object({
          entityName: z.string().min(1),
          contents: z.array(z.string().min(1)),
        })
      ),
    },
    async ({ observations }) => {
      await ensureSchema(env.DB);
      const results: Array<{ entityName: string; addedObservations: string[] }> = [];

      for (const entry of observations) {
        const entityName = entry.entityName.trim();
        const row = await env.DB
          .prepare("SELECT name, entity_type, observations, scope FROM entities WHERE name = ?")
          .bind(entityName)
          .first<any>();

        if (!row) {
          return text(`Entity not found: "${entityName}"`, true);
        }

        const entity = rowToEntity(row);
        const existingSet = new Set(entity.observations);
        const added: string[] = [];

        for (const rawContent of entry.contents) {
          const c = rawContent.trim();
          if (c && !existingSet.has(c)) {
            existingSet.add(c);
            added.push(c);
          }
        }

        const nextObs = [...existingSet];
        await env.DB
          .prepare("UPDATE entities SET observations = ?, updated_at = datetime('now') WHERE name = ?")
          .bind(JSON.stringify(nextObs), entityName)
          .run();

        results.push({ entityName, addedObservations: added });
      }

      return text(JSON.stringify(results, null, 2));
    }
  );

  // 3. create_relations
  server.tool(
    "create_relations",
    "Create directed relations between entities in active voice (e.g. from -> relationType -> to).",
    {
      relations: z.array(
        z.object({
          from: z.string().min(1).describe("Source entity name"),
          to: z.string().min(1).describe("Target entity name"),
          relationType: z.string().min(1).describe("Relation label, e.g. 'uses', 'deployed_on', 'owns'"),
        })
      ),
    },
    async ({ relations }) => {
      await ensureSchema(env.DB);
      const added: RelationRecord[] = [];

      for (const rel of relations) {
        const from = rel.from.trim();
        const to = rel.to.trim();
        const relationType = rel.relationType.trim();

        await env.DB
          .prepare(
            `INSERT OR IGNORE INTO relations (from_entity, to_entity, relation_type)
             VALUES (?, ?, ?)`
          )
          .bind(from, to, relationType)
          .run();

        added.push({ from, to, relationType });
      }

      return text(JSON.stringify({ relations: added }, null, 2));
    }
  );

  // 4. delete_entities
  server.tool(
    "delete_entities",
    "Delete entities and their associated relations from the knowledge graph.",
    {
      entityNames: z.array(z.string().min(1)),
    },
    async ({ entityNames }) => {
      await ensureSchema(env.DB);
      for (const rawName of entityNames) {
        const name = rawName.trim();
        await env.DB.batch([
          env.DB.prepare("DELETE FROM relations WHERE from_entity = ? OR to_entity = ?").bind(name, name),
          env.DB.prepare("DELETE FROM entities WHERE name = ?").bind(name),
        ]);
      }
      return text(`Deleted ${entityNames.length} entity(ies) and related edges.`);
    }
  );

  // 5. delete_observations
  server.tool(
    "delete_observations",
    "Remove specific observations from existing entities.",
    {
      deletions: z.array(
        z.object({
          entityName: z.string().min(1),
          observations: z.array(z.string()),
        })
      ),
    },
    async ({ deletions }) => {
      await ensureSchema(env.DB);
      for (const del of deletions) {
        const name = del.entityName.trim();
        const row = await env.DB
          .prepare("SELECT observations FROM entities WHERE name = ?")
          .bind(name)
          .first<any>();
        if (!row) continue;

        const removeSet = new Set(del.observations);
        const remaining = parseObservations(row.observations).filter((obs) => !removeSet.has(obs));

        await env.DB
          .prepare("UPDATE entities SET observations = ?, updated_at = datetime('now') WHERE name = ?")
          .bind(JSON.stringify(remaining), name)
          .run();
      }
      return text("Observations deleted successfully.");
    }
  );

  // 6. delete_relations
  server.tool(
    "delete_relations",
    "Delete specific directed relations from the knowledge graph.",
    {
      relations: z.array(
        z.object({
          from: z.string().min(1),
          to: z.string().min(1),
          relationType: z.string().min(1),
        })
      ),
    },
    async ({ relations }) => {
      await ensureSchema(env.DB);
      for (const rel of relations) {
        await env.DB
          .prepare(
            `DELETE FROM relations
             WHERE from_entity = ? AND to_entity = ? AND relation_type = ?`
          )
          .bind(rel.from.trim(), rel.to.trim(), rel.relationType.trim())
          .run();
      }
      return text("Relations deleted successfully.");
    }
  );

  // 7. read_graph
  server.tool(
    "read_graph",
    "Read entities and relations from the knowledge graph (optionally filtered by scope or limit).",
    {
      scope: z.string().optional().describe("Optional scope filter, e.g. 'global' or a project name"),
      limit: z.number().min(1).max(500).default(200),
    },
    async ({ scope, limit }) => {
      await ensureSchema(env.DB);

      const entityRes = scope
        ? await env.DB
            .prepare("SELECT name, entity_type, observations, scope FROM entities WHERE scope = ? ORDER BY updated_at DESC LIMIT ?")
            .bind(scope.trim(), limit)
            .all<any>()
        : await env.DB
            .prepare("SELECT name, entity_type, observations, scope FROM entities ORDER BY updated_at DESC LIMIT ?")
            .bind(limit)
            .all<any>();

      const entities = (entityRes.results ?? []).map(rowToEntity);
      const nameSet = new Set(entities.map((e) => e.name));

      const relRes = await env.DB
        .prepare("SELECT from_entity, to_entity, relation_type FROM relations LIMIT 1000")
        .all<any>();

      const relations = (relRes.results ?? [])
        .map(rowToRelation)
        .filter((r) => !scope || nameSet.has(r.from) || nameSet.has(r.to));

      return text(JSON.stringify({ entities, relations }, null, 2));
    }
  );

  // 8. search_nodes
  server.tool(
    "search_nodes",
    "Search entities by matching name, entityType, or observations, along with connecting relations.",
    {
      query: z.string().min(1).describe("Search keyword"),
      scope: z.string().optional().describe("Optional scope filter"),
    },
    async ({ query, scope }) => {
      await ensureSchema(env.DB);
      const pattern = `%${query.trim()}%`;

      const res = scope
        ? await env.DB
            .prepare(
              `SELECT name, entity_type, observations, scope
               FROM entities
               WHERE scope = ? AND (name LIKE ? COLLATE NOCASE OR entity_type LIKE ? COLLATE NOCASE OR observations LIKE ? COLLATE NOCASE)
               LIMIT 100`
            )
            .bind(scope.trim(), pattern, pattern, pattern)
            .all<any>()
        : await env.DB
            .prepare(
              `SELECT name, entity_type, observations, scope
               FROM entities
               WHERE name LIKE ? COLLATE NOCASE OR entity_type LIKE ? COLLATE NOCASE OR observations LIKE ? COLLATE NOCASE
               LIMIT 100`
            )
            .bind(pattern, pattern, pattern)
            .all<any>();

      const entities = (res.results ?? []).map(rowToEntity);
      const matchedNames = new Set(entities.map((e) => e.name));

      const relRes = await env.DB
        .prepare("SELECT from_entity, to_entity, relation_type FROM relations LIMIT 1000")
        .all<any>();

      const relations = (relRes.results ?? [])
        .map(rowToRelation)
        .filter((r) => matchedNames.has(r.from) || matchedNames.has(r.to));

      return text(JSON.stringify({ entities, relations }, null, 2));
    }
  );

  // 9. open_nodes
  server.tool(
    "open_nodes",
    "Retrieve specific entities by exact name and any relations among them.",
    {
      names: z.array(z.string().min(1)),
    },
    async ({ names }) => {
      await ensureSchema(env.DB);
      const cleanNames = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
      if (cleanNames.length === 0) {
        return text(JSON.stringify({ entities: [], relations: [] }, null, 2));
      }

      const placeholders = cleanNames.map(() => "?").join(", ");
      const res = await env.DB
        .prepare(`SELECT name, entity_type, observations, scope FROM entities WHERE name IN (${placeholders})`)
        .bind(...cleanNames)
        .all<any>();

      const entities = (res.results ?? []).map(rowToEntity);
      const nameSet = new Set(entities.map((e) => e.name));

      const relRes = await env.DB
        .prepare("SELECT from_entity, to_entity, relation_type FROM relations LIMIT 1000")
        .all<any>();

      const relations = (relRes.results ?? [])
        .map(rowToRelation)
        .filter((r) => nameSet.has(r.from) && nameSet.has(r.to));

      return text(JSON.stringify({ entities, relations }, null, 2));
    }
  );

  return server;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const server = createServer(env);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    await server.connect(transport);
    return transport.handleRequest(request);
  },
};
