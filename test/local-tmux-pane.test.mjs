// Run against a real Pi/TUI and a private tmux server; no external model or credentials.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const pkg = process.env.PI_ASIDE_TEST_PACKAGE ?? fileURLToPath(new URL('../', import.meta.url));
const seed = 'warm up parent';
const question = "First question: 中文 'quote' $(not-a-command) @thing?";
const followUp = 'ordinary child follow-up';
const relayRequest = 'Tell the parent agent: validated relay result';
const relayText = 'validated relay result';
const busyPrompt = 'keep parent busy';
const inlineQuestion = 'still inline?';
const answer = 'test model reply';
const fallbackSeed = 'warm up standalone Pi';
const fallbackQuestion = 'ask inline outside tmux';

async function until(probe, description, diagnostics) {
	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline) {
		const value = probe();
		if (value) return value;
		await delay(60);
	}
	assert.fail(`${description}\n${diagnostics?.() ?? ''}`);
}

function content(message) {
	return typeof message?.content === 'string' ? message.content : message?.content?.map(part => part.text ?? '').join('') ?? '';
}

test('explicit /aside splits the Pi pane, submits once, and relays only on request', { timeout: 75_000 }, async t => {
	const temp = mkdtempSync(join(tmpdir(), 'pa-test-'));
	const cwd = join(temp, 'project');
	const agent = join(temp, 'agent');
	const sessionDir = join(temp, 'sessions');
	const env = { PATH: process.env.PATH, HOME: temp, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1', TMPDIR: temp, TERM: 'xterm-256color', LC_ALL: 'C.UTF-8' };
	const socket = join(temp, 'tmux.sock');
	const tmux = (...args) => execFileSync('tmux', ['-S', socket, '-f', '/dev/null', ...args], { encoding: 'utf8', env }).trimEnd();
	const requests = [];
	let releaseParent;
	const waitParent = new Promise(resolve => { releaseParent = resolve; });
	const model = createServer(async (req, res) => {
		let raw = '';
		for await (const chunk of req) raw += chunk;
		const body = JSON.parse(raw);
		requests.push(body);
		const last = body.messages.at(-1);
		const text = content(last);
		if (text === busyPrompt) await waitParent;
		const call = text === relayRequest && last.role === 'user';
		const isInline = text.includes(inlineQuestion) || text.includes(fallbackQuestion);
		const delta = call
			? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_relay', type: 'function', function: { name: 'tell_agent', arguments: JSON.stringify({ message: relayText }) } }] }
			: { role: 'assistant', content: isInline ? '@@route: side\n\ninline model reply' : answer };
		const chunk = { id: 'test', object: 'chat.completion.chunk', created: 1, model: 'stub', choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }] };
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
	});
	t.after(() => {
		releaseParent();
		try { tmux('kill-server'); } catch { /* absent */ }
		model.closeAllConnections();
		model.close();
		rmSync(temp, { recursive: true, force: true });
	});
	await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
	for (const dir of [cwd, agent, sessionDir]) mkdirSync(dir);
	writeFileSync(join(agent, 'settings.json'), JSON.stringify({ packages: [pkg], defaultProvider: 'stub', defaultModel: 'stub', sessionDir, defaultProjectTrust: 'never' }));
	writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { stub: { baseUrl: `http://127.0.0.1:${model.address().port}/v1`, api: 'openai-completions', apiKey: 'not-a-real-key', models: [{ id: 'stub' }] } } }));
	const parent = tmux('new-session', '-d', '-x', '140', '-y', '48', '-c', cwd, '-P', '-F', '#{pane_id}', 'pi', '--tui-mode', 'regular', '--no-mcp');
	const parentWindow = tmux('display-message', '-pt', parent, '#{window_id}');
	const capture = pane => tmux('capture-pane', '-pet', pane, '-S', '-100');
	const send = (pane, text) => {
		tmux('send-keys', '-lt', pane, text);
		tmux('send-keys', '-t', pane, 'Enter');
	};
	const sessions = () => readdirSync(sessionDir).filter(name => name.endsWith('.jsonl')).map(name => ({
		path: join(sessionDir, name), entries: readFileSync(join(sessionDir, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)),
	}));
	const has = (session, role, text) => session?.entries.some(entry => entry.message?.role === role && content(entry.message).includes(text));
	const getParent = () => sessions().find(session => !session.entries[0].parentSession);
	const hasRelay = () => getParent()?.entries.some(entry => entry.type === 'custom_message' && entry.customType === 'aside' && content(entry).includes(relayText));
	const getSide = () => sessions().find(session => has(session, 'user', question));
	const countReplies = session => session?.entries.filter(entry => entry.message?.role === 'assistant' && content(entry.message) === answer).length ?? 0;
	const numRequests = text => requests.filter(req => content(req.messages.at(-1)) === text).length;

	await until(() => capture(parent).includes('stub'), 'parent Pi did not start', () => capture(parent));
	send(parent, seed);
	await until(() => has(getParent(), 'assistant', answer), 'no warmup response', () => capture(parent));
	// Make a different pane active to catch any accidental use of tmux focus as the split target.
	const sibling = tmux('split-window', '-v', '-t', parent, '-P', '-F', '#{pane_id}');
	send(parent, `/aside ${question}`);
	const child = await until(() => tmux('list-panes', '-t', parentWindow, '-F', '#{pane_id}').split('\n').find(id => id !== parent && id !== sibling), 'no split pane appeared', () => capture(parent));
	assert.equal(tmux('list-windows', '-F', '#{window_id}'), parentWindow);
	const geometry = pane => tmux('display-message', '-pt', pane, '#{pane_left} #{pane_top} #{pane_height}').split(' ').map(Number);
	assert.ok(geometry(child)[0] > geometry(parent)[0]);
	assert.deepEqual(geometry(child).slice(1), geometry(parent).slice(1));
	assert.equal(tmux('display-message', '-pt', sibling, '#{pane_active}'), '1');
	await until(() => numRequests(question) === 1 && countReplies(getSide()) === 2, 'child did not receive and answer first question', () => `${capture(parent)}\n${capture(child)}`);
	assert.equal(getSide().entries[0].parentSession, getParent().path);
	assert.equal(getSide().entries.filter(entry => entry.message?.role === 'user' && content(entry.message) === question).length, 1);
	assert.ok(!has(getParent(), 'user', question));
	assert.equal(requests.length, 2, 'warmup and child first question only');
	assert.ok(!readdirSync(sessionDir).some(name => name.endsWith('.aside-prompt')));
	send(child, '/reload');
	await until(() => capture(child).match(/reloaded|reload complete/i), 'child did not reload', () => capture(child));
	send(child, followUp);
	await until(() => numRequests(followUp) === 1 && countReplies(getSide()) === 3, 'child follow-up failed', () => capture(child));
	assert.equal(numRequests(question), 1);
	assert.ok(!has(getParent(), 'user', followUp));
	assert.ok(!hasRelay());
	send(child, relayRequest);
	await until(hasRelay, 'explicit relay did not reach parent', () => `${capture(parent)}\n${capture(child)}`);
	assert.ok(!has(getParent(), 'user', relayRequest));

	send(parent, '/aside-window legacy');
	await until(() => tmux('list-windows', '-F', '#{window_name}').split('\n').includes('aside:legacy'), 'legacy command did not open a window', () => capture(parent));
	const legacy = tmux('list-panes', '-t', ':aside:legacy', '-F', '#{pane_id}');
	await until(() => capture(legacy).includes('stub'), 'legacy Pi did not start', () => capture(legacy));
	assert.equal(tmux('list-panes', '-t', parentWindow, '-F', '#{pane_id}').split('\n').length, 3);
	assert.ok(sessions().some(session => session.entries.some(entry => entry.name === 'aside:legacy')));

	send(parent, busyPrompt);
	await until(() => numRequests(busyPrompt) === 1, 'parent did not enter the busy turn', () => capture(parent));
	send(parent, inlineQuestion);
	await until(() => requests.some(req => content(req.messages.at(-1)).includes(inlineQuestion)), 'plain question did not use the inline route', () => capture(parent));
	assert.ok(!has(getParent(), 'user', inlineQuestion));
	assert.equal(tmux('list-panes', '-t', parentWindow, '-F', '#{pane_id}').split('\n').length, 3);
	releaseParent();

	// Reuse the private TTY but remove the tmux environment from this Pi process.
	const standalone = tmux('new-window', '-n', 'standalone', '-c', cwd, '-P', '-F', '#{pane_id}',
		'env', '-u', 'TMUX', '-u', 'TMUX_PANE', 'pi', '--tui-mode', 'regular', '--no-mcp');
	await until(() => capture(standalone).includes('stub'), 'standalone Pi did not start', () => capture(standalone));
	send(standalone, fallbackSeed);
	await until(() => sessions().some(session => has(session, 'user', fallbackSeed) && has(session, 'assistant', answer)), 'no standalone warmup response', () => capture(standalone));
	send(standalone, `/aside ${fallbackQuestion}`);
	await until(() => capture(standalone).includes('inline model reply'), 'non-tmux explicit /aside did not fall back inline', () => capture(standalone));
	assert.ok(!sessions().some(session => has(session, 'user', fallbackQuestion)));
	assert.equal(tmux('list-panes', '-t', standalone, '-F', '#{pane_id}'), standalone);
});
