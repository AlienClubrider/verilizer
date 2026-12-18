// The server's HTTP API (docs/CONTRACT.md). Errors come back as one plain sentence.

export class ApiError extends Error {}

const enc = encodeURIComponent;

async function call(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError("Can't reach the Verilizer server. Check that it is running.");
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const msg = data && typeof data.error === "string" && data.error.trim() ? data.error.trim() : `The server answered ${res.status} without saying why.`;
    throw new ApiError(msg);
  }
  return data;
}

export const api = {
  repos: () => call("GET", "/api/repos"),
  branches: (repo) => call("GET", `/api/repos/${enc(repo)}/branches`),
  envs: () => call("GET", "/api/envs"),
  env: (env) => call("GET", `/api/envs/${enc(env)}`),
  startEnv: (repo, branch) => call("POST", "/api/envs", { repo, branch }),
  stopEnv: (env) => call("DELETE", `/api/envs/${enc(env)}`),
  resetEnv: (env) => call("POST", `/api/envs/${enc(env)}/reset`),
  entrypoints: (env) => call("GET", `/api/envs/${enc(env)}/entrypoints`),
  savePresets: (repo, id, presets) => call("PUT", `/api/repos/${enc(repo)}/entrypoints/${enc(id)}/presets`, { presets }),
  send: (env, req) => call("POST", `/api/envs/${enc(env)}/send`, req),
  runs: (env) => call("GET", `/api/envs/${enc(env)}/runs`),
  run: (env, runId) => call("GET", `/api/envs/${enc(env)}/runs/${enc(runId)}`),
  tables: (env, db) => call("GET", `/api/envs/${enc(env)}/db/${enc(db)}/tables`),
  table: (env, db, table, limit = 100) => call("GET", `/api/envs/${enc(env)}/db/${enc(db)}/tables/${enc(table)}?limit=${limit}`),
  queue: (env, q) => call("GET", `/api/envs/${enc(env)}/queues/${enc(q)}`),
  logs: (env, service, limit = 200) => call("GET", `/api/envs/${enc(env)}/logs?service=${enc(service)}&limit=${limit}`),
  scenarios: (repo) => call("GET", `/api/repos/${enc(repo)}/scenarios`),
  runScenario: (env, name) => call("POST", `/api/envs/${enc(env)}/scenarios/${enc(name)}/run`),
  eventsUrl: (env) => `/api/envs/${enc(env)}/events`,
  wizRuns: (repo, branch) => call("GET", `/api/repos/${enc(repo)}/wizualizer/runs?branch=${enc(branch)}`),
  wizRun: (repo, id) => call("GET", `/api/repos/${enc(repo)}/wizualizer/runs/${enc(id)}`),
  wizPageUrl: (repo, id, page) => `/api/repos/${enc(repo)}/wizualizer/runs/${enc(id)}/pages/${enc(page)}`,
};
