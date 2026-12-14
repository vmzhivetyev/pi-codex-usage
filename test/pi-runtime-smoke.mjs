// Run from this fork with: env -i "$(command -v node)" test/pi-runtime-smoke.mjs /path/to/pi-runtime
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const [workspace] = process.argv.slice(2);
assert.ok(workspace, "Pass the Pi runtime workspace path");
// macOS may inject this locale variable even under env -i.
assert.deepEqual(
	Object.keys(process.env).filter((name) => name !== "__CF_USER_TEXT_ENCODING"),
	[],
	"Use env -i to run this offline smoke test",
);
const extension = fileURLToPath(new URL("../index.ts", import.meta.url));
const modelProvider = "openai-codex";
const refreshIntervalMs = 30_000; // The production interval; no real time elapses.

test("Pi runtime resolves renewed Codex auth and redraws/clears status across lifecycle events", {
	timeout: 20_000,
}, async (t) => {
	const scratch = mkdtempSync(join(tmpdir(), "pi-codex-usage-smoke-"));
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	process.env.HOME = scratch;
	process.env.PI_CODING_AGENT_DIR = scratch;
	process.env.PI_OFFLINE = "1";
	process.env.PATH = scratch; // Prevent app-server fallback from launching a real Codex process.
	globalThis.fetch = async () => {
		throw new Error("Network forbidden");
	};

	const { InMemoryCredentialStore, InMemoryModelsStore } = await import(
		pathToFileURL(resolve(workspace, "packages/ai/dist/index.js"))
	);
	const {
		ModelRuntime,
		SessionManager,
		SettingsManager,
		createAgentSessionFromServices,
		createAgentSessionRuntime,
		createAgentSessionServices,
	} = await import(
		pathToFileURL(resolve(workspace, "packages/coding-agent/dist/index.js"))
	);
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	const credentials = new InMemoryCredentialStore();
	const setCodexCredential = (access) =>
		credentials.modify(modelProvider, async () => ({
			type: "oauth",
			access,
			refresh: "synthetic-refresh-token",
			expires: Date.now() + 3_600_000,
		}));
	await setCodexCredential("synthetic-access-first");
	await credentials.modify("anthropic", async () => ({
		type: "api_key",
		key: "synthetic-api-key",
	}));

	const requests = [];
	const unexpected = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		if (String(url) !== "https://chatgpt.com/backend-api/wham/usage") {
			unexpected.push(String(url));
			throw new Error("Network forbidden");
		}
		requests.push(new Headers(init.headers).get("authorization"));
		return Response.json({
			rate_limit: {
				primary_window: { used_percent: 25 },
				secondary_window: { used_percent: 50 },
			},
		});
	});

	const modelRuntime = await ModelRuntime.create({
		credentials,
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const codex = modelRuntime
		.getModels(modelProvider)
		.find(({ id }) => !id.includes("spark"));
	const anthropic = modelRuntime.getModel("anthropic", "claude-haiku-4-5");
	assert.ok(codex);
	assert.ok(anthropic);
	const settingsManager = SettingsManager.inMemory({
		packages: [],
		extensions: [],
	});
	const runtime = await createAgentSessionRuntime(
		async ({ cwd, agentDir, sessionManager }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir,
				modelRuntime,
				settingsManager,
				resourceLoaderOptions: {
					noExtensions: true,
					additionalExtensionPaths: [extension],
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
				},
			});
			assert.deepEqual(
				services.diagnostics.filter(({ type }) => type === "error"),
				[],
			);
			assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					model: codex,
				})),
				services,
				diagnostics: services.diagnostics,
			};
		},
		{
			cwd: scratch,
			agentDir: scratch,
			sessionManager: SessionManager.inMemory(scratch),
		},
	);

	let populated = Promise.withResolvers();
	const recordedStatuses = [];
	const errors = [];
	let disposed = false;
	try {
		await runtime.session.bindExtensions({
			mode: "interactive",
			onError: (error) => errors.push(error),
			uiContext: {
				theme: { fg: (_color, value) => value, bg: (_color, value) => value },
				setStatus: (key, value) => {
					assert.equal(key, "aa-codex-usage");
					recordedStatuses.push(value);
					if (value?.includes("█")) populated.resolve(value);
				},
			},
		});
		assert.match(await populated.promise, /^codex /);
		assert.deepEqual(requests, ["Bearer synthetic-access-first"]);

		await runtime.session.setModel(anthropic);
		assert.equal(recordedStatuses.at(-1), undefined);
		await setCodexCredential("synthetic-access-renewed");
		t.mock.timers.tick(refreshIntervalMs);
		assert.equal(requests.length, 1);
		populated = Promise.withResolvers();
		await runtime.session.setModel(codex);
		assert.match(await populated.promise, /^codex /);
		assert.deepEqual(requests, [
			"Bearer synthetic-access-first",
			"Bearer synthetic-access-renewed",
		]);

		await modelRuntime.logout(modelProvider);
		assert.equal(await modelRuntime.getAuth(codex), undefined);
		await assert.rejects(
			runtime.session.setModel(codex),
			/No API key for openai-codex/,
		);
		await runtime.dispose();
		disposed = true;
		const statusesAtShutdown = [...recordedStatuses];
		t.mock.timers.tick(refreshIntervalMs);
		assert.equal(recordedStatuses.at(-1), undefined);
		assert.deepEqual(recordedStatuses, statusesAtShutdown);
		assert.equal(requests.length, 2);
		assert.deepEqual(unexpected, []);
		assert.deepEqual(errors, []);
	} finally {
		if (!disposed) await runtime.dispose();
	}
});
