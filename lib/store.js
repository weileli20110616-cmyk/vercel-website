import { Redis } from "@upstash/redis";

// Drop-in replacement for the Netlify Blobs store used by the original code.
// It exposes the same get / setJSON / delete interface, backed by Upstash Redis.
// Keys are namespaced so this site can share a Redis database safely.
const PREFIX = "winsearch:";

let redis = null;
const memory = (globalThis.__winsearchMemoryStore ??= new Map());

function getRedis() {
  if (redis) return redis;
  const url =
    process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token =
    process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (!url || !token) {
    // Explicit opt-in for local testing only; never set this in production,
    // or data will live in process memory and vanish on restart.
    if (process.env.LOCAL_MEMORY_STORE === "1") return null;
    throw new Error(
      "缺少 Upstash Redis 环境变量（UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN），请先在 Vercel 项目中接入 Upstash Redis。"
    );
  }
  redis = new Redis({ url, token });
  return redis;
}

export function getStore() {
  return {
    async get(key) {
      const r = getRedis();
      if (!r) {
        const v = memory.get(PREFIX + key);
        return v === undefined ? null : JSON.parse(v);
      }
      const v = await r.get(PREFIX + key);
      if (v == null) return null;
      if (typeof v === "string") {
        try {
          return JSON.parse(v);
        } catch {
          return v;
        }
      }
      return v; // @upstash/redis may already deserialize JSON
    },
    async setJSON(key, value) {
      const text = JSON.stringify(value);
      const r = getRedis();
      if (!r) {
        memory.set(PREFIX + key, text);
        return;
      }
      await r.set(PREFIX + key, text);
    },
    async delete(key) {
      const r = getRedis();
      if (!r) {
        memory.delete(PREFIX + key);
        return;
      }
      await r.del(PREFIX + key);
    },
  };
}
