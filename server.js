#!/usr/bin/env node
'use strict';

/**
 * OCS AI 答题中转服务（零依赖）
 *
 * 作用：把大模型的对话接口，包装成 OCS 能识别的「题库接口」。
 *
 *   OCS 脚本 ──POST /search──> 本服务 ──/chat/completions──> 大模型 API
 *            <── {question,answer} ──        <── 自然语言 ──
 *
 * 设计要点（对应 OCS 的匹配算法）：
 *  1. 本服务承担「格式归一化」的全部脏活，让模型只负责语义判断。
 *     模型统一返回 JSON：{letters|verdict|blanks}，由本服务映射成 OCS 想要的答案形状。
 *  2. 单选/多选/判断一律返回**原始选项文本**（不是字母）。
 *     因为 OCS 的 resolver 会先做「归一化精确匹配」，再回填时用原始 innerText 定位 DOM，
 *     返回原始文本命中率最高；只返回字母则要靠兜底逻辑，判断题还会直接失配。
 *  3. 判断题必须返回与页面选项完全一致的文本（如「正确」「对」「√」）。
 *     OCS 的判断题匹配是全等比较，模型回「该说法正确」会失配，这里做了兜底改写。
 *
 * 零依赖：仅使用 Node 内置 http / 全局 fetch，无需 npm install。
 * 要求 Node >= 18（本仓库验证于 Node 22）。
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const ROOT = __dirname;

/* ============================================================
 * 1. 配置加载：进程环境变量 > .env 文件 > 代码默认值
 * ============================================================ */

/** 解析 .env 文件（极简实现，支持 # 注释与引号） */
function parseEnvFile(file) {
	if (!fs.existsSync(file)) return {};
	const out = {};
	for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith('#')) continue;
		const eq = line.indexOf('=');
		if (eq === -1) continue;
		const key = line.slice(0, eq).trim();
		let val = line.slice(eq + 1).trim();
		if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
			val = val.slice(1, -1);
		}
		if (key) out[key] = val;
	}
	return out;
}

const fileEnv = parseEnvFile(path.join(ROOT, '.env'));

function env(key, fallback) {
	const v = process.env[key] ?? fileEnv[key];
	return v === undefined || v === '' ? fallback : v;
}
function envInt(key, fallback) {
	const n = parseInt(env(key, ''), 10);
	return Number.isFinite(n) ? n : fallback;
}
function envBool(key, fallback) {
	const v = String(env(key, '')).toLowerCase();
	if (v === '') return fallback;
	return v === 'true' || v === '1' || v === 'yes' || v === 'on';
}
function envJson(key, fallback) {
	const v = env(key, '');
	if (!v) return fallback;
	try {
		return JSON.parse(v);
	} catch {
		log('warn', `配置项 ${key} 不是合法 JSON，已忽略：${v}`);
		return fallback;
	}
}

const CONFIG = {
	host: env('OCS_RELAY_HOST', '127.0.0.1'),
	port: envInt('OCS_RELAY_PORT', 8061),
	/** 可选。设置后，请求必须携带该 token，防止中转被他人白嫖（会消耗你的 API 额度） */
	authToken: env('RELAY_AUTH_TOKEN', ''),
	/** 同时请求大模型的并发数上限，防止 OCS 多线程搜题时打爆限流 */
	concurrency: Math.max(1, envInt('RELAY_CONCURRENCY', 2)),
	/** 失败重试次数（网络错误 / 429 / 5xx） */
	retries: Math.max(0, envInt('RELAY_RETRIES', 1)),
	/** 多答案（多选、多空填空）的分隔符，需与 OCS「答案分隔符」配置保持一致 */
	separator: env('RELAY_SEPARATOR', '#'),
	/** 单次大模型请求超时。OCS 侧「搜题最大耗时」默认 120 秒，这里要留出余量 */
	timeoutMs: envInt('LLM_TIMEOUT_MS', 90000),
	logLevel: env('RELAY_LOG', 'info'),
	llm: {
		baseUrl: env('LLM_BASE_URL', 'https://api.deepseek.com/v1'),
		apiKey: env('LLM_API_KEY', ''),
		model: env('LLM_MODEL', 'deepseek-chat'),
		temperature: Number(env('LLM_TEMPERATURE', '0')),
		maxTokens: envInt('LLM_MAX_TOKENS', 2048),
		/** JSON 输出模式，让模型直接吐 JSON 便于解析；个别兼容接口不支持时置 false */
		jsonMode: envBool('LLM_JSON_MODE', true),
		/** 追加到请求体的额外字段，例如 {"enable_thinking":false} */
		extraBody: envJson('LLM_EXTRA_BODY', {}),
		extraHeaders: envJson('LLM_EXTRA_HEADERS', {}),
	},
};

/* ============================================================
 * 2. 日志
 * ============================================================ */

const LEVELS = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };

function log(level, ...args) {
	if ((LEVELS[level] ?? 3) > (LEVELS[CONFIG.logLevel] ?? 3)) return;
	const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
	const tag = { error: 'ERROR', warn: 'WARN ', info: 'INFO ', debug: 'DEBUG' }[level] || 'INFO ';
	console.log(`[${ts}] ${tag}`, ...args);
}

/* ============================================================
 * 3. 并发限制器
 * ============================================================ */

function createLimiter(max) {
	let active = 0;
	const queue = [];

	const pump = () => {
		if (active >= max) return;
		const job = queue.shift();
		if (!job) return;
		active++;
		Promise.resolve()
			.then(job.fn)
			.then(job.resolve, job.reject)
			.finally(() => {
				active--;
				pump();
			});
	};

	return (fn) =>
		new Promise((resolve, reject) => {
			queue.push({ fn, resolve, reject });
			pump();
		});
}

const limitLLM = createLimiter(CONFIG.concurrency);

/* ============================================================
 * 4. 提示词构建
 * ============================================================ */

const SYSTEM_PROMPT = [
	'你是一个严谨的答题助手。',
	'你只输出一个 JSON 对象，不要输出任何解释、前后缀文字或 markdown 代码块。',
	'你必须先独立推理出正确答案，再按要求的字段输出。',
	'如果题目信息不足或你无法确定，也要给出你认为最可能的答案，不要返回空值。',
].join('\n');

/** 把选项列表渲染成带字母序号的文本 */
function renderOptions(options) {
	return options.map((text, i) => `${String.fromCharCode(65 + i)}. ${text}`).join('\n');
}

/**
 * 从题干中推断多选题应选几项。
 *
 * 中文题干常有「哪两个」「以下三项」「选出四项」这类明确的数量提示。
 * 把它显式告诉模型，能显著减少「把所有提到的选项都选上」的错误。
 * 识别不出时返回 0（不施加限制）。
 */
function inferCountHint(question) {
	if (!question) return 0;

	// 阿拉伯数字：哪2个 / 选出 2 项
	const digit = question.match(/(?:哪|选择|选出|以下|下列)\s*(\d)\s*(?:个|项|种|条)/);
	if (digit) {
		const n = parseInt(digit[1], 10);
		if (n >= 2) return n;
	}

	// 中文数字
	const cn = { 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
	const cnMatch = question.match(/(?:哪|选择|选出|以下|下列)\s*([两二三四五六七八九])\s*(?:个|项|种|条)/);
	if (cnMatch) {
		const n = cn[cnMatch[1]];
		if (n >= 2) return n;
	}

	return 0;
}

/**
 * 根据题型构建 user 提示词。
 *
 * 输出的 JSON 契约（只填当前题型相关的字段）：
 *   单选/多选 -> {"letters":["B"]}
 *   判断      -> {"verdict":true}
 *   填空      -> {"blanks":["答案1","答案2"]}
 *   未知/问答 -> {"answer":"自由文本"}
 */
function buildUserPrompt({ question, options, type, blankCount, countHint }) {
	const parts = [];
	const hasOptions = options.length > 0;

	const typeLabel = {
		single: '单选题',
		multiple: '多选题',
		judgement: '判断题',
		completion: '填空题',
	}[type];

	if (typeLabel) parts.push(`【题型】${typeLabel}`);
	parts.push(`【题目】\n${question}`);

	if (hasOptions) parts.push(`【选项】\n${renderOptions(options)}`);

	// 逐题型给出强约束指令，避免模型自由发挥导致格式对不上
	switch (type) {
		case 'single':
			parts.push('【要求】从上述选项中选出唯一的正确答案，输出它的字母（单个大写字母）。');
			parts.push('【输出格式】{"letters":["B"]}');
			break;
		case 'multiple':
			// 题干已明确数量时（如「哪两个」），直接告知模型，避免它多选
			if (countHint) {
				parts.push(`【要求】本题应选 ${countHint} 项，请只输出这 ${countHint} 项。`);
			} else {
				parts.push('【要求】选出所有正确的选项。');
			}
			parts.push(
				'letters 字段只放正确选项的字母，按字母从小到大排列；' +
					'错误选项的字母放 excluded 字段。不要在 letters 里混入错误选项。'
			);
			parts.push('【输出格式】{"letters":["A","C"],"excluded":["B","D"]}');
			break;
		case 'judgement':
			parts.push('【要求】判断题目陈述是否正确。陈述正确输出 true，错误输出 false。');
			parts.push('【输出格式】{"verdict":true}');
			break;
		case 'completion':
			parts.push(
				`【要求】按题目中空位出现的先后顺序给出填空答案，共 ${blankCount ? blankCount + ' 个空' : '若干空'}。` +
					`${
						blankCount
							? `必须返回恰好 ${blankCount} 项，不得多也不得少。`
							: '请自行判断空位数量，每一项对应一个空。'
					}` + '每个空只填最核心的内容，不要写「第一个空是」这类说明文字。'
			);
			parts.push('【输出格式】{"blanks":["答案1","答案2"]}');
			break;
		default: {
			// 无题型信息（在线搜题功能只传题干，不带选项），让模型自由作答
			if (hasOptions) {
				parts.push('【要求】选出正确答案，输出选项字母，若有多个按字母升序。');
				parts.push('【输出格式】{"letters":["A"]}');
			} else {
				parts.push('【要求】直接给出这道题的答案，力求简洁准确，不要展开讲解。');
				parts.push('【输出格式】{"answer":"答案内容"}');
			}
		}
	}

	return parts.join('\n\n');
}

/* ============================================================
 * 5. 大模型调用
 * ============================================================ */

class LLMError extends Error {
	constructor(message, { retryable = false, status } = {}) {
		super(message);
		this.name = 'LLMError';
		this.retryable = retryable;
		this.status = status;
	}
}

/** 调用 OpenAI 兼容的 /chat/completions 接口 */
async function callLLM({ question, options, type, blankCount, countHint }) {
	const url = CONFIG.llm.baseUrl.replace(/\/+$/, '') + '/chat/completions';

	const body = {
		model: CONFIG.llm.model,
		messages: [
			{ role: 'system', content: SYSTEM_PROMPT },
			{ role: 'user', content: buildUserPrompt({ question, options, type, blankCount, countHint }) },
		],
		temperature: CONFIG.llm.temperature,
		max_tokens: CONFIG.llm.maxTokens,
		...(CONFIG.llm.jsonMode ? { response_format: { type: 'json_object' } } : {}),
		...CONFIG.llm.extraBody,
	};

	let lastErr;
	for (let attempt = 0; attempt <= CONFIG.retries; attempt++) {
		if (attempt > 0) {
			// 指数退避，缓解 429 / 网络抖动
			const delay = 800 * attempt;
			log('debug', `第 ${attempt} 次重试，等待 ${delay}ms`);
			await new Promise((r) => setTimeout(r, delay));
		}

		let res;
		try {
			res = await fetch(url, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${CONFIG.llm.apiKey}`,
					...CONFIG.llm.extraHeaders,
				},
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(CONFIG.timeoutMs),
			});
		} catch (err) {
			// 网络错误、DNS、超时（AbortSignal.timeout 抛出 TimeoutError）
			lastErr = new LLMError(`连接大模型失败：${err?.message || err}`, { retryable: true });
			continue;
		}

		if (!res.ok) {
			const text = await res.text().catch(() => '');
			const retryable = res.status === 429 || res.status >= 500;
			lastErr = new LLMError(`大模型返回 HTTP ${res.status}：${text.slice(0, 300)}`, {
				retryable,
				status: res.status,
			});
			if (!retryable) break;
			continue;
		}

		let data;
		try {
			data = await res.json();
		} catch (err) {
			lastErr = new LLMError(`大模型响应不是合法 JSON：${err?.message || err}`, { retryable: true });
			continue;
		}

		const message = data?.choices?.[0]?.message;
		if (!message) {
			lastErr = new LLMError('大模型响应中缺少 choices[0].message', { retryable: true });
			continue;
		}

		// 推理模型的思维链字段不计入答案：优先用 content
		let content = message.content;
		if (typeof content !== 'string' || !content.trim()) {
			content = message.reasoning_content || '';
			if (content) log('debug', '模型 content 为空，回退到 reasoning_content 提取答案');
		}
		return { raw: content, model: data?.model || CONFIG.llm.model, usage: data?.usage };
	}

	throw lastErr || new LLMError('未知的大模型调用错误');
}

/* ============================================================
 * 6. 响应解析与格式归一化
 * ============================================================ */

/** 去掉 markdown 代码块，并截取第一个 { 到最后一个 } 之间的内容 */
function extractJson(text) {
	if (typeof text !== 'string') return null;
	let s = text.trim();
	s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
	const start = s.indexOf('{');
	const end = s.lastIndexOf('}');
	if (start === -1 || end === -1 || end <= start) return null;
	try {
		return JSON.parse(s.slice(start, end + 1));
	} catch {
		return null;
	}
}

/**
 * 仅保留字母、数字、中日韩文字，转小写，用于宽松比较。
 * 额外保留 √ × —— 它们是判断题常见的选项符号，若被过滤掉会导致选项无法识别。
 */
function norm(text) {
	return String(text ?? '')
		.toLowerCase()
		.replace(/[^a-z0-9\u2e80-\u9fff√×]/g, '');
}

/** 从数组中挑出「最可能的一个」字符串 */
function firstString(...vals) {
	for (const v of vals) {
		if (typeof v === 'string' && v.trim()) return v.trim();
		if (Array.isArray(v)) {
			const s = v.map((x) => String(x ?? '').trim()).filter(Boolean);
			if (s.length) return s.join(CONFIG.separator);
		}
	}
	return '';
}

/* ---- 字母 -> 选项文本 ---- */

/**
 * 把模型给出的字母/文本，映射成 OCS 页面上的**原始选项文本**。
 * 返回 { texts: string[], raw: string[] }
 */
function mapLettersToOptions(picked, options) {
	const texts = [];
	const raw = [];

	for (const item of picked) {
		const token = String(item ?? '').trim();
		if (!token) continue;

		// 情况一：单个字母 A-Z（最常见）
		const letterOnly = token.match(/^([A-Za-z])[.、,，:：)\]]*$/);
		if (letterOnly && options.length) {
			const idx = letterOnly[1].toUpperCase().charCodeAt(0) - 65;
			if (idx >= 0 && idx < options.length) {
				texts.push(options[idx]);
				raw.push(token);
				continue;
			}
		}

		// 情况二：模型直接返回了选项文本，或带有 "A. xxx" 的形式
		const stripped = token.replace(/^([A-Za-z])[.、,，:：)\]]\s*/, '');
		const n = norm(stripped);
		let matched = -1;
		if (n) {
			matched = options.findIndex((opt) => norm(opt) === n);
			// 退一步做包含匹配，解决模型省略了选项后半段的情况
			if (matched === -1 && n.length >= 2) {
				matched = options.findIndex((opt) => {
					const no = norm(opt);
					return no && (no.includes(n) || n.includes(no));
				});
			}
		}

		if (matched !== -1) {
			texts.push(options[matched]);
			raw.push(token);
		} else {
			// 完全对不上：保留原文，交给 OCS 的相似度匹配去兜底
			texts.push(token);
			raw.push(token);
		}
	}

	return { texts, raw };
}

/* ---- 判断题 -> 选项文本 ---- */

// 与 OCS core/resolvers/judgement.ts 的关键词表保持一致
const CORRECT_WORDS = ['是', '对', '正确', '确定', '√', '对的', '是的', '正确的', 'true', 't', 'yes', '1'];
const INCORRECT_WORDS = [
	'非',
	'否',
	'错',
	'错误',
	'×',
	'x',
	'错的',
	'不对',
	'不正确的',
	'不正确',
	'不是',
	'不是的',
	'false',
	'f',
	'no',
	'0',
];

/** 判定一个选项文本是「正确类」还是「错误类」 */
function classifyOption(text) {
	const t = norm(text);
	if (!t) return null;

	// 精确匹配优先
	if (INCORRECT_WORDS.includes(t)) return 'incorrect';
	if (CORRECT_WORDS.includes(t)) return 'correct';

	// 包含匹配：必须先判否定词（"不正确" 里含有 "正确"，顺序反了会误判）
	if (INCORRECT_WORDS.some((w) => w.length > 1 && t.includes(w))) return 'incorrect';
	if (CORRECT_WORDS.some((w) => w.length > 1 && t.includes(w))) return 'correct';
	return null;
}

/** 从模型文本中识别真假（用于 JSON 解析失败时的兜底） */
function detectVerdict(text) {
	// 先取整段文本判断；整段没命中时，再只看开头一小段，
	// 避免「这个说法是错误的，因为太阳从东边升起」这类长句因包含多个关键词而判错
	for (const seg of [String(text ?? ''), String(text ?? '').slice(0, 8)]) {
		const t = norm(seg);
		if (!t) continue;

		// 1. 整段就是真/假关键词（含单字的 对/错/是/否/√/×）
		if (INCORRECT_WORDS.includes(t)) return false;
		if (CORRECT_WORDS.includes(t)) return true;

		// 2. 布尔字面量（norm 已转小写）
		if (/^(true|yes|t|1)$/.test(t)) return true;
		if (/^(false|no|f|0)$/.test(t)) return false;

		// 3. 包含式匹配。必须先判否定词：'不正确' / '不对' 中含有 '正确' / '对'，
		//    顺序反了会把「不正确」误判成「正确」
		if (INCORRECT_WORDS.some((w) => t.includes(w))) return false;
		if (CORRECT_WORDS.some((w) => t.includes(w))) return true;
	}
	return null;
}

/**
 * 判断题：把 true/false 映射成页面上的原始选项文本。
 * 这一步是命中率的关键 —— OCS 判断题用全等比较，必须回传与选项一字不差的文本。
 */
function mapVerdictToOption(verdict, options) {
	const want = verdict ? 'correct' : 'incorrect';
	const idx = options.findIndex((opt) => classifyOption(opt) === want);
	if (idx !== -1) return options[idx];
	// 页面上找不到对应选项（例如选项是 "T"/"F" 之外的自定义文案），退回标准词
	return verdict ? '正确' : '错误';
}

/* ---- 主归一化入口 ---- */

/**
 * 从自由文本中提取选项字母。
 *
 * 只接受落在选项范围内的字母，避免把英文句子里的 "I"、"A" 之类
 * 误当成选项（例如 "I think A is right" 不应产生选项 I）。
 */
function extractLooseLetters(text, optionCount) {
	if (!optionCount) return [];
	const maxLetter = String.fromCharCode(64 + optionCount); // A + count - 1
	const found = String(text ?? '')
		.toUpperCase()
		.match(/\b([A-Z])\b/g);
	if (!found) return [];
	return found.map((s) => s.toUpperCase()).filter((ch) => ch >= 'A' && ch <= maxLetter);
}

/**
 * 在自由文本中查找出现了哪些选项的文本。
 * 用于模型直接复述选项内容、而不给字母的场景。
 */
function matchOptionsInText(text, options, countHint = 0, excludedOptions = []) {
	if (!text) return [];

	// 否定语境的标志词。模型常用它们说明「某选项不对」，
	// 这类被否定的选项绝不能计入答案——这是「多选全选」的主要成因。
	const NEGATIVE = [
		'不符',
		'不符合',
		'不是',
		'不选',
		'不在',
		'不对',
		'不正确',
		'不属于',
		'错误',
		'排除',
		'并非',
		'没有',
		'与题意',
		'无关',
		'not',
		'exclude',
		'except',
		'incorrect',
		'wrong',
	];

	// 模型在 JSON 里显式声明的错误选项，直接排除
	const explicitlyExcluded = new Set(excludedOptions);

	const picked = [];
	// 保留原文（仅转小写）用于定位：英文选项需要词边界，否则
	// "Java" 会命中 "JavaScript" 这类子串。
	const haystack = String(text).toLowerCase();

	/** 选项是否属于「可安全匹配」的类型（过短的纯 ASCII 选项误匹配风险过高） */
	const isMatchable = (opt) => {
		if (explicitlyExcluded.has(opt)) return false;
		const isCjk = /[\u2e80-\u9fff]/.test(opt);
		if (!isCjk && opt.replace(/[^a-z0-9]/gi, '').length < 2) return false;
		return true;
	};

	/**
	 * 在给定文本中查找该选项的所有出现位置。
	 * 中文按子串查找；英文要求词边界，避免 "Java" 命中 "JavaScript"。
	 */
	const findOccurrences = (opt, text = haystack) => {
		const spans = [];
		if (!isMatchable(opt)) return spans;

		const needle = opt.toLowerCase();

		if (/[\u2e80-\u9fff]/.test(opt)) {
			// 中文无词边界概念，按子串查找
			let i = text.indexOf(needle);
			while (i !== -1) {
				spans.push(i);
				i = text.indexOf(needle, i + needle.length);
			}
			return spans;
		}

		// 含非 ASCII 但无中文的混合选项，不做词边界处理，直接子串查找
		if (!/^[\x00-\x7f]+$/.test(opt)) {
			let i = text.indexOf(needle);
			while (i !== -1) {
				spans.push(i);
				i = text.indexOf(needle, i + needle.length);
			}
			return spans;
		}

		const pattern = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		let m;
		const re = new RegExp(`(?<![a-z0-9])${pattern}(?![a-z0-9])`, 'g');
		while ((m = re.exec(text)) !== null) {
			spans.push(m.index);
			if (m.index === re.lastIndex) re.lastIndex++; // 防止零宽匹配死循环
		}
		return spans;
	};

	/** 该选项是否在给定文本中出现 */
	const occursIn = (text, opt) => findOccurrences(opt, text).length > 0;

	/**
	 * 判定「否定」的作用范围。
	 *
	 * 难点：否定词既可以后置（"Photoshop 不是编程语言"），
	 * 也可以出现在没有主语的后续分句里（"白菜和萝卜是蔬菜，不属于水果"）。
	 * 处理方式：
	 *   1. 按句号/分号切「句子」—— 跨句的否定不生效
	 *      （否则「…是德国和日本。美国与中国同属亚洲。」里的否定会误伤前句）
	 *   2. 句内按逗号切「分句」，否定词先否定同分句内出现的选项
	 *   3. 若该分句内没有任何选项，则否定**前一个分句**里的选项
	 *      （对应「…是蔬菜，不属于水果」这种省略主语的否定）
	 */
	// 分隔符需同时覆盖中英文：「。！？；」与「.!?;」（英文句号尤其关键）
	const sentences = haystack.split(/[。！？!?\n；;.]/).filter((s) => s.trim());

	// 收集所有被否定的选项文本
	const negatedOptions = new Set();

	for (const sentence of sentences) {
		// 按逗号切分句，同时保留每个分句的起止位置
		const clauses = [];
		{
			const re = /[^，,、]+[，,、]?/g;
			let m;
			while ((m = re.exec(sentence)) !== null) {
				if (m[0].trim()) clauses.push(m[0]);
				if (m.index === re.lastIndex) re.lastIndex++;
			}
		}
		if (!clauses.length) continue;

		// 某个分句里提到了哪些选项
		const mentionsOf = (clause) => options.filter((opt) => occursIn(clause, opt));

		for (let i = 0; i < clauses.length; i++) {
			const clause = clauses[i];
			const hasNegation = NEGATIVE.some((w) => clause.includes(w));
			if (!hasNegation) continue;

			const local = mentionsOf(clause);
			if (local.length) {
				// 否定词与本分句内的选项同级：否定它们
				for (const opt of local) negatedOptions.add(opt);
			} else if (i > 0) {
				// 分句内无选项（省略主语的否定）：否定前一个分句里的选项
				for (const opt of mentionsOf(clauses[i - 1])) negatedOptions.add(opt);
			}
		}
	}

	// 汇总：被提到过、且未被否定的选项即为答案
	for (const opt of options) {
		if (!isMatchable(opt)) continue;
		if (!findOccurrences(opt).length) continue;
		if (negatedOptions.has(opt)) continue;

		picked.push(opt);
	}

	// 数量兜底：若超过题干声明的应选数量，保留页面顺序靠前的若干项
	if (countHint && picked.length > countHint) {
		return picked.slice(0, countHint);
	}

	return picked;
}

/**
 * 填空题兜底：从自然语言里抽出各空的答案。
 */
function extractBlanksLoose(rawText, blankCount) {
	// 去掉 markdown 强调符、引号、以及结尾的句号
	let s = String(rawText ?? '')
		.replace(/\*\*/g, '')
		.trim();

	const SEPARATORS = /[、，,;；|#\n]/;

	// 多空：按分隔符切分，数量吻合才采用
	if (blankCount >= 2) {
		const parts = s
			.split(SEPARATORS)
			.map((p) => p.replace(/^[\s"'“”‘’]+|[\s"'“”‘’。.]+$/g, '').trim())
			.filter(Boolean);
		if (parts.length === blankCount) return parts;
		return [];
	}

	// 单空：优先剥离「……是 / 为 / ：」这类引导语，只保留答案部分
	s = s.replace(/。\s*$/, '').trim();
	const leadMatch = s.match(/[是为：:]\s*([^是为：:]+)$/);
	if (leadMatch) s = leadMatch[1];

	s = s.replace(/^[\s"'“”‘’]+|[\s"'“”‘’]+$/g, '').trim();
	// 仍然过长（像是完整句子）时判为不可靠
	if (!s || s.length > 60) return [];
	return [s];
}

/**
 * 将模型的原始输出归一化为 OCS 可用的答案字符串。
 *
 * 两条路径：
 *   A. 模型按约定返回 JSON —— 直接映射（source 为 letters/verdict/blanks）
 *   B. 模型返回自然语言 —— 按题型做语义提取（source 为 *-loose）
 * 每条路径都做了类型感知，避免把自然语言原样丢给 OCS 的严格匹配算法。
 *
 * @returns {{answer:string, source:string, confident:boolean}}
 */
function normalizeAnswer(rawText, { type, options, blankCount, countHint = 0 }) {
	const parsed = extractJson(rawText);
	const hasOptions = options.length > 0;
	const text = typeof rawText === 'string' ? rawText.trim() : '';

	/**
	 * 组装选择题答案：去重 + 单选截断 + 多选按页面顺序。
	 *
	 * 多选题的数量校验：题干明确了数量（如「哪两个」）时，
	 * 若模型给出的数量超出，说明它很可能把解释里提到的干扰项也算进来了。
	 * 此时裁剪到题干数量并降级为「低置信」——
	 * 因为「全选」在多选题里必然判错，裁剪后至少保留了答对的可能。
	 */
	const buildChoiceAnswer = (texts, source) => {
		let uniq = [...new Set(texts)];
		let confident = true;

		if (type === 'single') {
			uniq = uniq.slice(0, 1);
		} else {
			uniq.sort((a, b) => options.indexOf(a) - options.indexOf(b));
			if (countHint && uniq.length > countHint) {
				uniq = uniq.slice(0, countHint);
				confident = false;
				source = source + '-overcount';
			} else if (countHint && uniq.length < countHint) {
				confident = false;
			}
		}

		return { answer: uniq.join(CONFIG.separator), source, confident };
	};

	// ===================== 选择题 =====================
	if ((type === 'single' || type === 'multiple') && hasOptions) {
		// A 路径：JSON 里的 letters
		let picked = [];
		if (parsed) {
			const candidate = parsed.letters ?? parsed.answer ?? parsed.options ?? parsed.choices;
			picked = Array.isArray(candidate) ? candidate : candidate != null ? [candidate] : [];
		}
		if (picked.length) {
			const { texts } = mapLettersToOptions(picked, options);
			const valid = texts.filter((t2) => options.includes(t2));
			if (valid.length) return buildChoiceAnswer(valid, 'letters');
		}

		// B 路径：从自然语言中提取
		// B1. 先试字母（"答案：A。" / "AC" / "A、C"）
		const srcText = parsed ? firstString(parsed.answer, parsed.text, parsed.content) || text : text;
		const loose = extractLooseLetters(srcText, options.length);
		if (loose.length) {
			const { texts } = mapLettersToOptions(loose, options);
			const valid = texts.filter((t2) => options.includes(t2));
			if (valid.length) return buildChoiceAnswer(valid, 'letters-loose');
		}

		// B2. 再试「选项文本是否出现在回答里」（模型复述选项内容、而非给字母）
		// 若模型在 JSON 里显式声明了 excluded，一并作为排除依据（可能是字母，也可能是选项文本）
		let excludedOptions = [];
		if (Array.isArray(parsed?.excluded)) {
			const { texts } = mapLettersToOptions(parsed.excluded.map(String), options);
			excludedOptions = texts.filter((t2) => options.includes(t2));
		}
		const inText = matchOptionsInText(srcText, options, countHint, excludedOptions);
		if (inText.length) return buildChoiceAnswer(inText, 'text-loose');
	}

	// ===================== 判断题 =====================
	if (type === 'judgement') {
		let verdict = null;
		if (parsed) {
			if (typeof parsed.verdict === 'boolean') verdict = parsed.verdict;
			else if (parsed.verdict != null) verdict = detectVerdict(String(parsed.verdict));
			else verdict = detectVerdict(firstString(parsed.answer, parsed.letters));
		}
		if (verdict === null) verdict = detectVerdict(text);

		if (verdict !== null) {
			return {
				answer: mapVerdictToOption(verdict, options),
				source: parsed ? 'verdict' : 'verdict-loose',
				confident: true,
			};
		}
	}

	// ===================== 填空题 =====================
	if (type === 'completion') {
		// A 路径：JSON 里的 blanks
		if (parsed) {
			const candidate = parsed.blanks ?? parsed.answer ?? parsed.answers;
			let blanks = [];
			if (Array.isArray(candidate)) blanks = candidate.map((b) => String(b ?? '').trim()).filter(Boolean);
			else if (typeof candidate === 'string' && candidate.trim()) blanks = [candidate.trim()];
			if (blanks.length) {
				return { answer: blanks.join(CONFIG.separator), source: 'blanks', confident: true };
			}
		}
		// B 路径：从自然语言中抽取
		const blanks = extractBlanksLoose(text, blankCount || options.length || 1);
		if (blanks.length) {
			return { answer: blanks.join(CONFIG.separator), source: 'blanks-loose', confident: false };
		}
	}

	// ===================== 通用兜底 =====================
	const fallback = parsed
		? firstString(parsed.answer, parsed.text, parsed.content, parsed.result)
		: text;

	if (fallback) {
		return { answer: fallback, source: 'fallback', confident: false };
	}

	return { answer: '', source: 'empty', confident: false };
}

/* ============================================================
 * 7. 题目参数解析（兼容多种请求形式）
 * ============================================================ */

const TYPE_ALIASES = {
	single: 'single',
	单选: 'single',
	单选题: 'single',
	0: 'single',
	multiple: 'multiple',
	多选: 'multiple',
	多选题: 'multiple',
	1: 'multiple',
	completion: 'completion',
	填空: 'completion',
	填空题: 'completion',
	3: 'completion',
	judgement: 'judgement',
	判断: 'judgement',
	判断题: 'judgement',
	4: 'judgement',
};

function normalizeType(value) {
	const key = String(value ?? '').trim().toLowerCase();
	return TYPE_ALIASES[key] || TYPE_ALIASES[value] || '';
}

/** 选项可能以 \n 分隔的字符串、数组、或带序号文本传入，统一拆成数组（丢弃空白项） */
function parseOptions(value) {
	if (value == null) return [];
	let list;
	if (Array.isArray(value)) list = value.map((v) => String(v ?? ''));
	else list = String(value).split(/\r?\n/);

	return list.map((s) => s.trim()).filter(Boolean);
}

/**
 * 推断填空题的空位数量。
 *
 * OCS 传给题库的 options 是各填空框 innerText 的拼接，而填空框没有文本，
 * 所以 N 个空传过来就是 N-1 个换行符：
 *   1 个空 -> ""        2 个空 -> "\n"      3 个空 -> "\n\n"
 * 因此：请求里显式给出 blankCount 时优先采用；否则按换行符数量推断
 * （空字符串按 1 个空处理）。
 */
function inferBlankCount(rawOptions, explicit) {
	const n = parseInt(explicit, 10);
	if (Number.isFinite(n) && n > 0) return n;
	if (rawOptions == null) return 0;
	const s = Array.isArray(rawOptions) ? rawOptions.join('\n') : String(rawOptions);
	return s.split(/\r?\n/).length;
}

/** 从请求里取出 { question, options, type, blankCount } */
function parseQuestionPayload(body) {
	const question = String(body.question ?? body.title ?? body.q ?? body.text ?? '').trim();
	const rawOptions = body.options ?? body.option ?? body.choices;
	const options = parseOptions(rawOptions);
	const type = normalizeType(body.type ?? body.questionType);
	const blankCount = type === 'completion' ? inferBlankCount(rawOptions, body.blankCount ?? body.blanks) : 0;
	return { question, options, type, blankCount };
}

/* ============================================================
 * 8. HTTP 服务
 * ============================================================ */

function readBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on('data', (c) => {
			size += c.length;
			if (size > 2 * 1024 * 1024) {
				reject(new Error('请求体过大'));
				req.destroy();
				return;
			}
			chunks.push(c);
		});
		req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		req.on('error', reject);
	});
}

function sendJson(res, status, payload) {
	const text = JSON.stringify(payload);
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Content-Length': Buffer.byteLength(text),
		// OCS 走 GM_xmlhttpRequest 不受 CORS 限制，这里补上方便浏览器 fetch 模式调试
		'Access-Control-Allow-Origin': '*',
		'Access-Control-Allow-Headers': '*',
		'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
	});
	res.end(text);
}

/** 处理一次答题请求 */
async function handleSearch(payload) {
	const { question, options, type, blankCount } = parseQuestionPayload(payload);

	if (!question) {
		return { status: 400, body: { code: 1, message: '缺少题目内容（question/title）' } };
	}

	// 多选题的题干常含「哪两个」这类数量提示，用于约束模型不要多选
	const countHint = type === 'multiple' ? inferCountHint(question) : 0;

	const started = Date.now();
	try {
		// 走并发限制器，避免 OCS 多线程搜题时触发大模型限流
		const { raw, model, usage } = await limitLLM(() => callLLM({ question, options, type, blankCount, countHint }));

		const { answer, source, confident } = normalizeAnswer(raw, { type, options, blankCount, countHint });
		const cost = ((Date.now() - started) / 1000).toFixed(2);

		if (!answer) {
			log('warn', `未能解析出答案 [${type || 'unknown'}] 耗时${cost}s 原始输出：${String(raw).slice(0, 120)}`);
			return {
				status: 200,
				body: { code: 1, message: 'AI 未能给出可用的答案', question, raw: String(raw).slice(0, 500) },
			};
		}

		log(
			'info',
			`[${type || 'unknown'}] ${question.slice(0, 30).replace(/\s+/g, ' ')} => ${answer.slice(0, 60)}` +
				`（${source}${confident ? '' : '/低置信'}，${cost}s${usage?.total_tokens ? `，${usage.total_tokens}tok` : ''}）`
		);

		return {
			status: 200,
			body: {
				code: 0,
				question,
				answer,
				// extra_data.ai 会让 OCS 界面给该答案打上蓝色「AI」标签
				extra_data: {
					ai: true,
					model,
					source,
					confident,
					// 多选题题干推断出的应选数量（0 表示未识别出）
					...(type === 'multiple' ? { countHint } : {}),
				},
			},
		};
	} catch (err) {
		const message = err?.message || String(err);
		log('error', `答题失败：${message}`);
		return { status: 200, body: { code: 1, message, question } };
	}
}

const server = http.createServer(async (req, res) => {
	let url;
	try {
		url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
	} catch {
		return sendJson(res, 400, { code: 1, message: '非法 URL' });
	}

	if (req.method === 'OPTIONS') {
		return sendJson(res, 204, {});
	}

	// 健康检查
	if (url.pathname === '/health') {
		return sendJson(res, 200, {
			code: 0,
			status: 'ok',
			model: CONFIG.llm.model,
			baseUrl: CONFIG.llm.baseUrl,
			apiKeyConfigured: Boolean(CONFIG.llm.apiKey),
			concurrency: CONFIG.concurrency,
		});
	}

	// 简单说明页
	if (url.pathname === '/' && req.method === 'GET') {
		return sendJson(res, 200, {
			service: 'OCS AI 答题中转',
			endpoints: { 'POST /search': '题库接口', 'GET /health': '健康检查' },
			model: CONFIG.llm.model,
		});
	}

	if (url.pathname !== '/search') {
		return sendJson(res, 404, { code: 1, message: '未找到该路径，可用路径：/search、/health' });
	}

	// 简单鉴权
	if (CONFIG.authToken) {
		const provided =
			req.headers['x-relay-token'] ||
			(req.headers.authorization || '').replace(/^Bearer\s+/i, '') ||
			url.searchParams.get('token');
		if (provided !== CONFIG.authToken) {
			return sendJson(res, 401, { code: 1, message: '鉴权失败：token 不正确' });
		}
	}

	try {
		let payload = {};

		if (req.method === 'GET') {
			payload = Object.fromEntries(url.searchParams.entries());
		} else if (req.method === 'POST') {
			const raw = await readBody(req);
			const contentType = String(req.headers['content-type'] || '');
			if (raw) {
				if (contentType.includes('application/x-www-form-urlencoded')) {
					payload = Object.fromEntries(new URLSearchParams(raw).entries());
				} else {
					try {
						payload = JSON.parse(raw);
					} catch {
						// 少数题库配置会以表单形式提交，这里兜一下
						payload = Object.fromEntries(new URLSearchParams(raw).entries());
					}
				}
			}
		} else {
			return sendJson(res, 405, { code: 1, message: '仅支持 GET / POST' });
		}

		const { status, body } = await handleSearch(payload);
		return sendJson(res, status, body);
	} catch (err) {
		log('error', `请求处理异常：${err?.message || err}`);
		return sendJson(res, 500, { code: 1, message: err?.message || '中转服务内部错误' });
	}
});

/* ============================================================
 * 9. 启动
 * ============================================================ */

/**
 * 被 require 时不自动启动服务，只导出内部函数，便于单元测试。
 * 直接 `node server.js` 运行时 require.main === module，正常启动。
 */
if (require.main === module) {
	if (!CONFIG.llm.apiKey) {
		log('warn', '尚未配置 LLM_API_KEY，请复制 .env.example 为 .env 后填写，服务仍会启动但答题必然失败。');
	}

	server.listen(CONFIG.port, CONFIG.host, () => {
		log('info', `OCS AI 答题中转已启动：http://${CONFIG.host}:${CONFIG.port}`);
		log('info', `模型：${CONFIG.llm.model}（${CONFIG.llm.baseUrl}）`);
		log('info', `并发上限：${CONFIG.concurrency}，超时：${CONFIG.timeoutMs}ms，分隔符：${CONFIG.separator}`);
		log('info', `题库接口：http://${CONFIG.host}:${CONFIG.port}/search`);
		if (CONFIG.authToken) log('info', '已启用 token 鉴权（RELAY_AUTH_TOKEN）');
	});

	for (const sig of ['SIGINT', 'SIGTERM']) {
		process.on(sig, () => {
			log('info', '正在关闭中转服务...');
			server.close(() => process.exit(0));
			// 兜底：2 秒后强制退出，避免长连接卡住
			setTimeout(() => process.exit(0), 2000).unref();
		});
	}
}

module.exports = {
	normalizeAnswer,
	matchOptionsInText,
	inferCountHint,
	extractJson,
	detectVerdict,
	mapVerdictToOption,
	extractBlanksLoose,
	parseQuestionPayload,
	normalizeType,
	mapLettersToOptions,
	CONFIG,
};
