/**
 * dsh-better-compaction-for-local — browser half.
 *
 * Hand-written client bundle in the loader's lazy-CJS factory format
 * (`window.__ModuleLoader__.load({ id: <package name>, factory })`) — same
 * recipe as dsh-exa-distill's client half. No build step: the artifact IS this
 * file.
 *
 * Contributes:
 * - one Settings left-sidebar section (`settings.section`, order 57): two tabs
 *   (Quick setup: subagent exemption + profiles editor; Custom setup: config
 *   selector + nine collapsible group drawers);
 * - one in-conversation prompt bar (`conversation.chat.turnTail` slot): polls
 *   the host route /refuse-compaction/state.json per (sessionId, turn) and
 *   renders interception info with 「本回合放行」/「立即压缩」 buttons — the
 *   block-first "ask" channel (D1), no userQuestions transcript pollution.
 *
 * State lives in host memory; nothing is written to the session log (unknown
 * non-ignorable events are rejected by the restore validator).
 */
window.__ModuleLoader__.load({
  id: 'dsh-better-compaction-for-local',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    var React = require('react')

    /** Must equal the bundle row id and the host settings namespace. */
    var NS = 'refuse-compaction'
    var inject = ['slots', 'configForms', 'locale', 'uiSession']

    /**
     * 可引导压缩（guided compaction）客户端运行时。
     * 「立即压缩」→ 宿主进入引导态（提示条只留「取消」）→ 客户端把一条
     * pending interaction 发布到 ctx.uiSession；`conversation.composer` chain
     * 的 selector 看到它就选我们的 GuidedComposer 接管输入框。取消/提交完成
     * 后撤下 pending interaction，默认输入框自然回来。
     */
    var GUIDE_INTERACTION_KIND = 'refuse-compaction:guide'
    var guideRuntime = { publisher: null, interactions: {}, released: {} }

    function hasGuideRuntime() {
      return typeof guideRuntime.publisher === 'function'
    }

    /** 为会话发布引导态 pending interaction（幂等）。返回是否处接管态。 */
    function ensureGuideInteraction(sessionId) {
      var sid = String(sessionId)
      if (!hasGuideRuntime()) return false
      if (guideRuntime.interactions[sid] !== undefined) return true
      var interaction = {
        key: GUIDE_INTERACTION_KIND + ':' + sid,
        kind: GUIDE_INTERACTION_KIND,
        sessionId: sid,
        at: Date.now(),
      }
      try {
        var remove = guideRuntime.publisher(interaction, function () { return Promise.resolve() })
        guideRuntime.interactions[sid] = { interaction: interaction, remove: remove }
        return true
      } catch (error) {
        return false
      }
    }

    function dropGuideInteraction(sessionId) {
      var sid = String(sessionId)
      var entry = guideRuntime.interactions[sid]
      if (entry === undefined) return
      delete guideRuntime.interactions[sid]
      try { entry.remove() } catch (error) { /* 幂等 */ }
    }

    /**
     * 本地已交还控制权（按了「开始压缩」/「取消」）：在 host 确认引导态结束之前，
     * 轮询结果可能还是旧的 guide.active=true；released 标记挡住这种竞态导致的重新接管。
     */
    function releaseGuide(sessionId) {
      guideRuntime.released[String(sessionId)] = true
    }

    /**
     * 按 state.json 的 guide 字段决定输入框接管：仅「压缩意图注入已开启 + 引导中 +
     * 没在提交压缩 + 本地也没交还过」才发布。关闭（enabled !== true）时绝不接管，
     * 并撤下已有接管。旧宿主没有 enabled 字段也按关闭处理。
     */
    function applyGuideFromState(data, sessionId) {
      if (!data || typeof data !== 'object' || !data.guide || typeof data.guide !== 'object' || sessionId === undefined) return
      var gsid = String(sessionId)
      if (data.guide.enabled === true && data.guide.active === true) {
        if (data.guide.committing === true || guideRuntime.released[gsid] === true) dropGuideInteraction(gsid)
        else ensureGuideInteraction(gsid)
      } else {
        delete guideRuntime.released[gsid]
        dropGuideInteraction(gsid)
      }
    }

    /** 读当前草稿（InputState 投影）：引用节点在 clipboardText 里已是 Markdown 引用块。 */
    function readDraftOf(state) {
      return state && typeof state.draft === 'string' ? state.draft : ''
    }

    /**
     * turnTail 条目的 owner props 在不同 DSH 版本里可能换形状：0.2.2-rc.3 是
     * `{ turn: TurnLocation, seq, openFile }`（回合号在 `turn.turn`），也可能被
     * 包成 `{ owner: {...} }`，或直接给数字。这里全部兜住，取不到才算缺失。
     */
    function ownerTurn(props) {
      if (props === undefined || props === null) return undefined
      var candidates = [
        props.turn,
        props.owner && props.owner.turn,
        props.location && props.location.turn,
      ]
      for (var i = 0; i < candidates.length; i++) {
        var c = candidates[i]
        if (typeof c === 'number' && isFinite(c)) return c
        if (c !== null && typeof c === 'object' && typeof c.turn === 'number' && isFinite(c.turn)) return c.turn
      }
      return undefined
    }

    /** 同上，会话 id 的取值面（session 作用域注入，或 owner 上带的字段）。 */
    function ownerSession(props) {
      if (props === undefined || props === null) return undefined
      var candidates = [
        props.sessionId,
        props.owner && props.owner.sessionId,
        props.session && props.session.id,
        props.binding && props.binding.sessionId,
      ]
      for (var i = 0; i < candidates.length; i++) {
        if (typeof candidates[i] === 'string' && candidates[i] !== '') return candidates[i]
      }
      return undefined
    }

    /**
     * Message catalogue. English is the terminal fallback in DSH's lookup chain,
     * so it has to be complete; every other locale may omit keys and inherit.
     */
    var MESSAGES = {
      en: {
        sectionLabel: 'Refuse compaction',
        intro1:
          'Intercepts DSH\'s AUTO-triggered context compaction while manual /compact stays untouched. Tiers: temporary blocks the next 3 turns (auto-switches to manual at >=90% occupancy); manual asks you via an in-conversation bar on each turn\'s first attempt; forbid rejects all auto compaction; off does nothing. Changing the tier clears all per-session overrides.',
        intro2:
          'Overflow recovery (the provider already confirmed the context window is exceeded) is only blocked by forbid by default; temporary/manual never block it. When dsh-exa-distill is installed and its "hold compaction before digests land" option is on, pressure compaction is held while distilled digests are pending (a 95% occupancy safety valve releases it).',
        tierLabel: 'Tier',
        tierDesc: 'Off = no interception. Temporary = block the next 3 turns. Manual = ask before each turn\'s first automatic compaction. Forbid = reject all automatic compaction (manual /compact always allowed).',
        tierOff: 'Off (no effect)',
        tierTemporary: 'Temporary refuse (next 3 turns)',
        tierManual: 'Manual refuse (ask each turn)',
        tierForbid: 'Forbid (reject all auto)',
        spareOverflowLabel: 'Overflow fallback release',
        spareOverflowDesc: 'Under the Forbid tier with this switch off, both native overflow recovery and overflow takeover are blocked; once the context overflows, only manual /compact can recover the conversation. Keep it on: after enabling, overflow goes through native recovery — or takeover when overflow takeover is on.',
        overflowTakeoverLabel: 'Overflow takeover (compact older history only)',
        overflowTakeoverDesc: 'When the context overflows, keep the latest rounds verbatim and compact only the history before them, instead of compacting the whole conversation. Falls back to native compaction when takeover is infeasible. Default off. It exists only to keep the conversation usable when native overflow recovery would fail on a too-short context; enabling it changes compaction semantics — its compaction behavior is no longer equal to DSH native.',
        overflowTakeoverOn: 'On',
        barTakeover: 'Overflow takeover: kept the latest {k} round(s) verbatim, compressed older history',
        promptBarLabel: 'In-conversation interception prompt bar',
        promptBarDesc: 'When an interception happens, show the reason and occupancy at the end of that turn. The Manual tier adds four buttons: compact now / refuse / quiet for 3 turns / stop asking. A busy “compact now” becomes an approval for the next compaction point instead of being dropped.',
        subagentExemptLabel: 'Exempt subagent sessions (engine auto compaction only)',
        subagentExemptDesc: 'On by default. When on, engine-driven automatic compaction in subagent sessions is left entirely to native DSH: the plugin does not intercept tiers, does not take over overflow, and does not inject retention intent into summaries; subagent sessions also do not match the profiles below. Parent-side compact_subagent, subagent readout reporting, auto-resume after truncation, context awareness and the final defense line are not affected. When off, subagent sessions are governed by the tier and profiles just like main sessions.',
        revealAheadLabel: 'Gauge reveal ahead',
        revealAheadDesc: 'How close to the compaction point the occupancy gauge starts showing. 0.2 = show at 20% left. 0.95 = show almost immediately.',
        autoResumeLabel: 'Auto-resume after truncation',
        autoResumeDesc: 'When output stops at the cap, send “continue” for you instead of waiting for a click. Continue only = just that message. Continue + compact history = first condense everything before the cut-off turn, keeping that turn intact. The “output token cap reached” notice stays — it is part of the turn record.',
        autoResumeOff: 'Off',
        autoResumeContinue: 'Continue only (no compaction)',
        autoResumeRecover: 'Continue + compact history before the truncated turn',
        autoResumeMaxLabel: 'Auto-resume limit',
        autoResumeMaxDesc: 'Stop auto-continuing after this many in a row and wait for you. Your own next message resets the count.',
        autoResumeMinTailLabel: 'Compaction threshold (output space left)',
        autoResumeMinTailDesc: 'Continue + compact history only compacts when the remaining output space is short. The number here is where “short” starts: 8192 means above ~8,000 tokens left it only sends “continue”, below that it compacts.',
        barResumed: 'Turn ended at the output cap — continuing automatically ({n}/{max})',
        barResumedCompressed: 'Turn ended at the output cap — history condensed, continuing automatically ({n}/{max})',
        barResumeExhausted: 'Auto-resume limit reached ({n}/{max}) — waiting for you',
        outputGuardLabel: 'Output budget guard',
        outputGuardDesc: 'Activates the first time the context is past the compaction point without being compacted (you refused, or compaction failed). The plugin then lowers this turn\'s output cap based on the remaining context and notes it on the gauge; the cap returns to normal after compaction. Disabled when the tier is Off.',
        outputGuardAuto: 'On',
        outputGuardOff: 'Off',
        warmupLabel: 'Warm up after compaction (experimental)',
        warmupDesc: 'When on, a prefill request is sent to the model right after compaction finishes, so the model re-reads the new context in advance. New messages sent during warmup are held inside DSH and released once it finishes — invisible from your side. It quietly moves the re-read of the post-compaction context into your idle time, cutting the wait for the first turn after compaction. Caveats: it does not reduce total time spent, only moves the re-read to before your next input; it adds 1 token of redundant output (a zero-output request cannot be constructed); and the warmup cost is paid even if you send no new message after compaction. When enabled in the global config it applies to all models; when enabled only in a named profile, it applies only to routes matched by that profile.',
        warmupModelsLabel: 'Warmup models',
        warmupModelsDesc: 'Only warm up for these routes: provider or provider/model, separated by commas or spaces (case-insensitive substring match); * or empty = all models, the old behavior. Use the provider id. Example: basalt/qwen4-basalt-2. The manual /warmup self-test is not gated.',
        contextAwareLabel: 'Context awareness (experimental)',
        contextAwareDesc: 'Experimental. When enabled in the global config it applies to all models; when enabled only in a named profile, it applies only to routes matched by that profile. Once the occupancy gauge starts showing (occupancy passes the gauge threshold), before each turn the model is told how many tokens remain in the context window (max − used). A context_headroom tool is also added so the model can measure the remaining context when the call actually runs; the result arrives on the next step. The note is frozen for a turn to avoid a new snapshot every step. Off by default.',
        contextAwareModelsLabel: 'Context awareness models',
        contextAwareModelsDesc: 'Only affect these routes: provider or provider/model, separated by commas or spaces (case-insensitive substring match); * or empty = all models. Use the provider id. Example: basalt/qwen4-basalt-2.',
        contextAwareToolLabel: 'Context headroom tool',
        contextAwareToolDesc: 'While context awareness is on and the route matches, register context_headroom for that session: it measures at call time and returns remaining, used, window, compaction point and occupancy, plus compaction status (whether a compaction is in flight, the latest special-compaction outcome, whether overflow takeover is armed and its trigger threshold); the result reaches the model on the next step. Off = only inject the note, no tool.',
        contextAwareNoteLabel: 'Headroom note template',
        contextAwareNoteDesc: 'Template for the injected note. Placeholders: {remaining} (max context − used), {used}, {window}, {point} (compaction point), {toCompaction}, {percent}, {toolHint} (tool hint when the tool is on). Empty falls back to the default.',
        finalDefenseLabel: 'Final defense line (experimental)',
        finalDefenseDesc: 'When the model is thinking, or right after a tool result returns, and the remaining output space (context window − used tokens) has fallen to the threshold, insert one custom reminder into this session: stop side quests, summarize progress for the user, and write a detailed handoff document if needed. Never triggers while the model is writing visible output or calling a tool. Triggers at most once per crossing (a new crossing after compaction can fire again). When enabled in the global config it applies to all models; when enabled only in a named profile, it applies only to routes matched by that profile. Off by default.',
        finalDefenseModelsLabel: 'Final defense models',
        finalDefenseModelsDesc: 'Only affect these routes: provider or provider/model, separated by commas or spaces (case-insensitive substring match); * or empty = all models. Use the provider id. Example: basalt/qwen4-basalt-2.',
        finalDefensePercentLabel: 'Final defense remaining percent threshold',
        finalDefensePercentDesc: 'Trigger when the remaining output space (window − used) is at most this percent of the model context window. 0 = do not use this bound. Converted to tokens as floor(window × percent / 100). When both percent and tokens are set, the smaller converted bound (the one closest to the context limit) wins.',
        finalDefenseTokensLabel: 'Final defense remaining tokens threshold',
        finalDefenseTokensDesc: 'Trigger when the remaining output space (window − used) is at most this many tokens. 0 = do not use this bound. When both percent and tokens are set, the smaller converted bound (the one closest to the context limit) wins; with only one set, only that one is used.',
        finalDefenseNoteLabel: 'Final defense message template',
        finalDefenseNoteDesc: 'Template of the custom message inserted by the final defense line. Placeholders: {remaining} (tokens still available now), {used}, {window}, {threshold} (effective remaining-token threshold), {percent} (remaining percent), {route} (provider/model). Empty falls back to the default.',
        gaugePoint: 'compaction point',
        gaugeOutputGuard: 'Context headroom is close to the output cap — the allowed output budget will be lowered automatically',
        gaugeToCompaction: 'to compaction point',
        gaugeSessionOverride: 'Session override active — click any tier to set the global tier and clear this session override',
        gaugeTierPrompt: 'Tier',
        tierShortOff: 'Off',
        tierShortTemporary: 'Temp',
        tierShortManual: 'Manual',
        tierShortForbid: 'Forbid',
        reset: 'Restore default',
        resetTitle: 'Clear your override and fall back to the composition default',
        loading: 'Reading host settings…',
        noService: 'The settings service is unavailable (the refuse-compaction namespace is not mounted).',
        unavailable: 'The host does not expose the refuse-compaction namespace, so there is nothing to edit.',
        readOnly: 'This connection is read-only, so changes are not written to the host.',
        barAsk: 'Auto compaction intercepted — allow it for this turn?',
        barBlocked: 'Auto compaction intercepted',
        barAllowed: 'Allowed for this turn (asks again next turn)',
        barRefused: 'Refused for this turn (will ask again next turn)',
        barCompacted: 'Manual compaction done',
        barQueued: 'Approved — the next compaction checkpoint will compact automatically',
        barRepeat: '{n} auto attempts blocked this turn',
        barReleased: 'Released by the distill linkage (occupancy too high)',
        barOccupancy: 'occupancy',
        barOccupancyUnknown: 'occupancy unknown',
        barBusy: 'Agent is busy — try again after the turn ends',
        barCompactBtn: 'Compact now',
        barRefuseBtn: 'Refuse',
        barGuide: 'Type your retention intent in the message box to steer what compaction keeps — quoting text is supported. Press send to start compaction.',
        barGuideBusy: 'Compacting with your retention intent…',
        barCancelBtn: 'Cancel',
        guidePlaceholder: 'Say what matters most — and what matters less — for this compaction…',
        guideSend: 'Start compaction',
        guideSending: 'Compacting…',
        guideError: 'Compaction did not run: {error}',
        guidedCompactionLabel: 'Compaction intent injection',
        guidedCompactionDesc: 'Off by default. When on, every compaction summary request gets an internal note for the summarizer only: the latest N rounds of the span being condensed (adjustable via “Automatic recent-rounds reference”, which appears below once the switch is on, alongside the “subagent compaction tool” and “self-requested special compaction tool” switches), plus the retention intent you type after clicking “Compact now” — which takes over the message box first and applies only to that compaction. When off, DSH native compaction behaviour takes over: nothing is injected into the summary prompt, and “Compact now” compacts directly without taking over the message box. Turning it on changes compaction semantics: summary requests get the retention intent and recent-rounds reference block appended, so summaries and compaction no longer behave like native DSH.',
        guidedKeepRoundsLabel: 'Compaction intent injection: automatic recent-rounds reference',
        guidedKeepRoundsDesc: 'How many recent rounds of the span being condensed are quoted to the summarizer as a reference. 1 = the most recent round (default); 0 = no automatic reference. Rounds are taken only from the messages actually being compacted — never from the verbatim tail DSH keeps — so nothing is duplicated. Only applies while “Compaction intent injection” is on.',
        subagentCompactToolLabel: 'Compaction intent injection: subagent compaction tool',
        subagentCompactToolDesc: 'When on, the main model (parent agent) gets the compact_subagent tool: it can request a special compaction of one subagent with a retention intent it writes — the same intent injection as /compact-sp, addressed from the parent to a child. The subagent\'s automatic compaction is still governed by the tier; this tool never approves an automatic compaction. Default on; when off, the tool is unavailable and queued intents no longer run. Only effective while “Compaction intent injection” is on.',
        selfCompactNeverAutoApproveLabel: 'Compaction intent injection: auto-approve self-requested special compaction when the approval policy is never',
        selfCompactNeverAutoApproveDesc: 'Controls what happens when the model calls request_special_compaction while the session approval policy is “never” (never ask for approval). On: the request skips the user and is approved directly (the plugin writes the approval audit pair itself), and the special compaction runs. Off (default): the request is rejected directly, matching the approval service\'s deterministic never-policy behavior. Under the “ask” policy the normal approval flow applies regardless of this switch. Only effective while “Compaction intent injection” is on.',
        selfCompactToolLabel: 'Compaction intent injection: self-requested special compaction tool',
        selfCompactToolDesc: 'When on, the main model (parent agent) gets the request_special_compaction tool: it can request a special compaction of its own session with a retention intent it writes — the same intent injection as /compact-sp. Default on; when off, the tool is unavailable, and a call through an already-held tool definition returns “disabled”. Only effective while “Compaction intent injection” is on. When this switch and “Final defense” are both on and final defense is in effect for the current route, the special compaction tool description adds: “When context headroom is low, prioritize completing the handoff first, then try calling this tool to steer the compaction direction.”',
        profilesLabel: 'Profiles (different compaction settings per model route)',
        profilesDesc: 'Each profile matches models by route tokens: * matches any route; a token without / matches every model of that provider; a token with / matches provider/model exactly. Priority: exact > provider > wildcard; when several profiles match a route, the highest priority wins and a tie at the same priority is a conflict — that session falls back to native DSH compaction with a warning below (saving is not blocked). Matching sessions apply its overrides when the session is created (or when the plugin reloads); unset fields follow the global settings, and unmatched sessions follow the global settings too. A profile can override any setting on the Custom setup page; the Quick setup editor covers the common ones. Up to 4 named profiles (5 configs in total including Global). Changes only affect new conversations or sessions after a reload. Subagent sessions do not use profiles while “Exempt subagent sessions” is on.',
        profilesEmpty: 'No profiles yet. Click “Add profile” to give specific models their own compaction controls.',
        profileAdd: 'Add profile',
        profileRemove: 'Remove',
        profileDefaultName: 'Profile {n}',
        profileNameLabel: 'Profile name',
        profileModelsLabel: 'Model routes (*, provider, or provider/model)',
        profileModelsDesc: 'Comma- or space-separated, case-insensitive: * matches any route; a token without / matches every model of that provider; a token with / matches provider/model exactly. Priority: exact > provider > wildcard; empty = this profile never matches.',
        profileOverridesLabel: 'Overrides (unset = follow global)',
        profileFollowGlobal: 'Follow global',
        profileOverrideTier: 'Tier',
        profileOverrideSpareOverflow: 'Spare overflow',
        profileOverrideOverflowTakeover: 'Overflow takeover',
        profileOverridePromptBar: 'Interception prompt bar',
        profileOverrideGuidedCompaction: 'Intent injection',
        profileOverrideSubagentCompactTool: 'Subagent compaction tool',
        profileOverrideSelfCompactNeverAutoApprove: 'Never auto-approve',
        profileOverrideSelfCompactTool: 'Special compaction tool',
        profileOverrideAutoResume: 'Auto-resume',
        profileOverrideWarmup: 'Warm-up',
        profileOverrideContextAware: 'Context awareness',
        profileOverrideFinalDefense: 'Final defense',
        profileConflictBanner: 'Profile conflict warning: these tokens appear in more than one profile — sessions on those routes (without a higher-priority match) fall back to native DSH compaction (saving is not blocked): {tokens}',
        tabQuick: 'Quick setup (concise)',
        tabCustom: 'Custom setup (detailed)',
        quickReminder: 'When a model name matches no profile, the global settings apply.',
        currentConfigLabel: 'Config being edited',
        globalConfigLabel: 'Global config',
        currentConfigDesc: 'Choose the global config or a profile saved on the Quick setup page. A named profile shows the value currently in effect for every setting (its own override, or the global value when unset); editing a field saves it as an override on that profile, and “Reset to follow global” clears the override.',
        resetToGlobal: 'Reset to follow global',
        resetToGlobalTitle: 'Clear this override and follow the global value again',
        groupTierTitle: 'Tier management',
        groupOverflowTitle: 'Overflow and takeover',
        groupInjectionTitle: 'Compaction intent injection',
        groupAutoResumeTitle: 'Auto-resume after truncation',
        groupWarmupTitle: 'Invisible warm-up after compaction',
        groupContextTitle: 'Context awareness',
        groupFinalDefenseTitle: 'Final defense line',
        groupOutputGuardTitle: 'Output budget guard',
        groupMiscTitle: 'Other',
        profileLimitReached: 'Up to {n} named profiles (5 configs in total including Global). Remove one before adding another.',
        warmupIdleMsLabel: 'Warm-up delay after compaction',
        warmupIdleMsDesc: 'How long to wait after compaction finishes before sending the warm-up prefill. If you start a new turn during that window the warm-up is skipped so it does not compete with the engine. Default 3000 ms.',
        warmupAwaitMaxMsLabel: 'Warm-up wait cap for the next turn',
        warmupAwaitMaxMsDesc: 'How long the next turn may wait for the warm-up to finish before being released (the warm-up itself is not aborted). Default 60000 ms.',
        barQuiet3Btn: 'Quiet for 3 turns',
        barQuietForeverBtn: 'Stop asking',
        whyTemporary: 'temporary refuse',
        whyTemporaryLeft: 'temporary refuse ({n} turns left)',
        whyForbid: 'forbid',
        whyForbidOverflow: 'forbid (overflow included)',
        whyLinkHold: 'holding for distill digests',
        whyManual: 'manual refuse',
        whyTierSwitch: 'occupancy >=90%, switched to manual',
      },
      zh: {
        sectionLabel: '拒绝压缩',
        intro1:
          '拦截 dsh 自动触发的上下文压缩，手动 /compact 不受影响。档位：临时拒绝 = 拦接下来 3 个回合（占用率 ≥90% 自动切为手动拒绝）；手动拒绝 = 每回合首次自动压缩尝试先拦截并在对话流询问；禁止 = 驳回所有自动压缩；关闭 = 无任何效果。改档会清除全部会话级运行时覆盖。',
        intro2:
          '溢出恢复（provider 已确认上下文超限）默认只被「禁止」档拦截，临时/手动档永不拦。装了 dsh-exa-distill 且开启「精简结果替换前不压缩」时，有待落盘摘要会拦住压力压缩，精简落盘后自然放行（占用率 ≥95% 安全阀放行）。',
        tierLabel: '档位',
        tierDesc: '关闭 = 不拦截任何自动压缩。临时拒绝 = 接下来 3 个回合内拦截。手动拒绝 = 每回合第一次自动压缩前先问你。禁止 = 驳回所有自动压缩（手动 /compact 永远放行）。',
        tierOff: '关闭（无任何效果）',
        tierTemporary: '临时拒绝（接下来 3 个回合）',
        tierManual: '手动拒绝（每回合询问）',
        tierForbid: '禁止（驳回全部自动压缩）',
        spareOverflowLabel: '溢出兜底放行',
        spareOverflowDesc: '禁止档下该开关关闭时，DSH 原生溢出恢复与溢出接管均会被拦截，上下文超限后对话只能靠手动 /compact 挽回；推荐开启（开启后禁止档的溢出走原生恢复，溢出接管开启时则走接管）。',
        overflowTakeoverLabel: '溢出接管（只压旧历史）',
        overflowTakeoverDesc: '上下文溢出时，不再全量压缩对话，而是保留最近几轮原文、只压缩它们之前的旧历史。接管不可行时自动回退原生压缩。默认关闭。该功能仅为了防止上下文过短时原生溢出恢复失效而导致的对话不可用；开启会改变压缩语义，其压缩行为不再等于 DSH 原生。',
        overflowTakeoverOn: '开启',
        barTakeover: '溢出接管：最近 {k} 轮原样保留，已压缩更早的历史',
        promptBarLabel: '对话内拦截提示条',
        promptBarDesc: '拦截发生时，在那一回合末尾显示原因和占用率。「手动拒绝」档会带四个按钮：立即压缩 / 拒绝 / 三回合内不再问 / 不再问。点「立即压缩」时如果正忙，会改成批准下一个压缩点，不会白点。',
        subagentExemptLabel: '子代理会话豁免（仅引擎自动压缩）',
        subagentExemptDesc: '默认开启。开启后，子代理会话的引擎自动压缩完全交还 DSH 原生：插件不拦截档位、不做溢出接管、摘要不做保留意图注入；子代理会话也不参与下方「多配置」路由匹配。父代理的 compact_subagent、子代理读数上报，以及「截断后自动恢复」、上下文感知、最终防线不受影响。关闭后，子代理会话与主会话一样受档位与多配置治理。',
        revealAheadLabel: '仪表提前量',
        revealAheadDesc: '距离压缩点还剩多少比例时，开始显示占用仪表。0.2 = 还剩 20% 就显示。调到 0.95 几乎一开始就显示。',
        autoResumeLabel: '截断后自动恢复',
        autoResumeDesc: '模型输出到上限被切断时，自动替你发一句「继续」，不用手动点。只继续 = 只发这一句。压缩历史后再继续 = 先把被切断那一轮之前的历史压成摘要，被切断的那一轮原样保留。注意：那句「已达到输出 token 上限」提示不会消失，它是回合记录的一部分。',
        autoResumeOff: '关闭',
        autoResumeContinue: '只继续（不压缩）',
        autoResumeRecover: '压缩历史后再继续',
        autoResumeMaxLabel: '自动恢复次数上限',
        autoResumeMaxDesc: '连续自动继续这么多次后停手，等你接手。你自己发一条消息就会重新计数。',
        autoResumeMinTailLabel: '压缩门槛（剩余输出空间）',
        autoResumeMinTailDesc: '「压缩历史后再继续」只在剩余输出空间不足时才真的压缩。这里填的数字就是「剩多少算不足」：填 8192，就是还能写 8,000 字以上时只发「继续」，不足 8,000 才压缩。',
        barResumed: '回合在输出上限处结束——已自动继续（{n}/{max}）',
        barResumedCompressed: '回合在输出上限处结束——已压缩历史并自动继续（{n}/{max}）',
        barResumeExhausted: '自动恢复已达上限（{n}/{max}）——等你接手',
        outputGuardLabel: '输出预算守门',
        outputGuardDesc: '首次出现「上下文已超过压缩点却没被压缩」（你拒绝了，或压缩失败）时激活，插件会根据当前上下文余量临时调小这一轮能输出的上限，并在仪表上提醒；压缩后输出上限会自动恢复。档位选「关闭」时此功能停用。',
        outputGuardAuto: '开启',
        outputGuardOff: '关闭',
        warmupLabel: '压缩后无感预热（实验功能）',
        warmupDesc: '开启后，在执行完压缩时会向模型发送一次 prefill 请求，引导模型完成对压缩后新上下文的重读，期间发送的新对话请求会暂时停留在 DSH 中，等待预热完毕后再发出，用户视角无感。相当于在空闲时静默完成对压缩后上下文的重读，减少压缩后第一轮对话的等待时间。局限：没有减少实际消耗的时间，只是将重读环节放在你的下一次输入前完成；会引入 1 token 的冗余输出（无法构造无输出的请求）；即使在压缩后你不再发新请求，这轮“预热”成本也要付。全局配置开启后对所有模型生效；只有命名配置开启时，仅命中该配置的路由生效。',
        warmupModelsLabel: '预热生效模型',
        warmupModelsDesc: '仅对这些路由生效：provider 或 provider/model，逗号或空格分隔（大小写不敏感的子串匹配）；* 或留空 = 所有模型（旧行为）。路由必须写 provider id，例如 basalt/qwen4-basalt-2。手动 /warmup 自检不受此限制。',
        contextAwareLabel: '上下文感知（实验功能）',
        contextAwareDesc: '实验功能。全局配置开启后对所有模型生效；只有命名配置开启时，仅命中该配置的路由生效。占用越过仪表显示阈值后，每一轮开始前告诉模型当前上下文余量还有多少 token（最大上下文 − 当前已用）；同时提供 context_headroom 工具，在工具真正执行时现测余量（结果下一步到达模型）。同一回合内提示文本冻结，避免每步产生新快照。默认关闭。',
        contextAwareModelsLabel: '上下文感知生效模型',
        contextAwareModelsDesc: '仅对这些路由生效：provider 或 provider/model，逗号或空格分隔（大小写不敏感的子串匹配）；* 或留空 = 所有模型。路由必须写 provider id，例如 basalt/qwen4-basalt-2。',
        contextAwareToolLabel: '上下文余量查询工具',
        contextAwareToolDesc: '上下文感知开启且路由命中时，给该会话注册 context_headroom 工具：执行时现测一次，返回发起调用时的余量、已用、窗口、压缩点与占用率，并附带压缩状态（是否有压缩进行中、最近一次特殊压缩结果、溢出接管是否已武装及触发门槛）；结果在下一步进入模型上下文。关闭后只注入提示、不暴露工具。',
        contextAwareNoteLabel: '余量提示模板',
        contextAwareNoteDesc: '注入的余量提示模板。占位符：{remaining}（最大上下文 − 当前已用）、{used}、{window}、{point}（压缩点）、{toCompaction}（距压缩点）、{percent}（占用百分比）、{toolHint}（工具开启时的调用提示）。留空回退默认模板。',
        finalDefenseLabel: '最终防线（实验功能）',
        finalDefenseDesc: '当模型正在思考，或工具结果刚返回，且剩余输出空间（上下文窗口 − 当前已用）降到阈值以内时，向本会话插入一条自定义提醒：立刻停止多余的行为，向用户总结进度，必要时生成详细交接文档。模型正在输出正文或调用工具时不会触发；每越过阈值一次最多触发一次（压缩成功后再次降到阈值内可再次触发）。全局配置开启后对所有模型生效；只有命名配置开启时，仅命中该配置的路由生效。默认关闭。',
        finalDefenseModelsLabel: '最终防线生效模型',
        finalDefenseModelsDesc: '仅对这些路由生效：provider 或 provider/model，逗号或空格分隔（大小写不敏感的子串匹配）；* 或留空 = 所有模型。路由必须写 provider id，例如 basalt/qwen4-basalt-2。',
        finalDefensePercentLabel: '最终防线剩余百分比阈值',
        finalDefensePercentDesc: '剩余输出空间（窗口 − 已用）不超过模型上下文窗口的这个百分比时触发，0 = 不使用这一项。按实际上下文长度折算成 token 数：floor(窗口 × 百分比 / 100)。与剩余 token 数同时填写时，取折算后更小的那个阈值（最靠近上下文上限）。',
        finalDefenseTokensLabel: '最终防线剩余 token 数阈值',
        finalDefenseTokensDesc: '剩余输出空间（窗口 − 已用）不超过这个 token 数时触发，0 = 不使用这一项。与剩余百分比同时填写时，取两者折算成 token 后更小的那个阈值（最靠近上下文上限）；只填一项时只按该项判定。',
        finalDefenseNoteLabel: '最终防线消息模板',
        finalDefenseNoteDesc: '最终防线插入的自定义消息模板。占位符：{remaining}（当前剩余输出空间 token 数）、{used}（当前已用）、{window}（模型上下文窗口）、{threshold}（本次生效的剩余阈值 token）、{percent}（剩余百分比）、{route}（provider/model）。留空回退默认模板。',
        gaugePoint: '压缩点',
        gaugeOutputGuard: '上下文余量已贴近输出上限，将自动压低允许的上限值',
        gaugeToCompaction: '距压缩点',
        gaugeSessionOverride: '会话覆盖生效中——点击任意档位 = 写全局档并清除本会话覆盖',
        gaugeTierPrompt: '档位',
        tierShortOff: '关闭',
        tierShortTemporary: '临时',
        tierShortManual: '手动',
        tierShortForbid: '禁止',
        reset: '恢复默认',
        resetTitle: '清除该字段的用户覆盖，回到组装层默认值',
        loading: '正在读取宿主配置…',
        noService: '设置服务不可用（refuse-compaction 命名空间未挂载）。',
        unavailable: '宿主未提供 refuse-compaction 命名空间，这里没有可编辑的内容。',
        readOnly: '当前连接只读，改动不会写入宿主。',
        barAsk: '已拦截自动压缩——要放行本回合的自动压缩吗？',
        barBlocked: '已拦截自动压缩',
        barAllowed: '本回合已放行（下一回合恢复拦截）',
        barRefused: '已拒绝本回合自动压缩（下一回合再次询问）',
        barCompacted: '已手动压缩上下文',
        barQueued: '已批准：下一个压缩检查点自动执行压缩',
        barRepeat: '本回合已拦 {n} 次自动压缩',
        barReleased: '精简联动放行（占用率过高，不再保持）',
        barOccupancy: '占用',
        barOccupancyUnknown: '占用率未知',
        barBusy: '会话忙碌——回合结束后可再试',
        barCompactBtn: '立即压缩',
        barGuide: '在对话框里输入你的保留意图以影响压缩的重点，也支持引用文本；按下发送键即开始压缩',
        barGuideBusy: '正在按你的保留意图压缩…',
        barCancelBtn: '取消',
        guidePlaceholder: '写下哪些内容重要、哪些不重要（用来决定摘要的详略）…',
        guideSend: '开始压缩',
        guideSending: '正在压缩…',
        guideError: '压缩未执行：{error}',
        guidedCompactionLabel: '压缩意图注入',
        guidedCompactionDesc: '默认关闭。开启后，每次压缩的摘要请求会附带一段只给摘要器的内部提示：把本次被压缩区间里最近 N 轮对话原文作为参考（开启后可在下方调整「自动最近 N 轮参考」轮数，并可开关「子代理压缩工具」「模型自主申请特殊压缩工具」），并在点击「立即压缩」后先接管输入框，收集你对这次摘要的取舍意图（只对那一次压缩生效）。关闭时由 DSH 原生压缩行为接管：摘要提示词不做任何注入，点「立即压缩」直接执行，不接管输入框。开启会改变压缩语义：摘要请求会附加保留意图与最近 N 轮参考块，摘要与压缩行为不再等于 DSH 原生。',
        guidedKeepRoundsLabel: '压缩意图注入：自动最近 N 轮参考',
        guidedKeepRoundsDesc: '每次压缩时，从本次真正会被压进摘要的区间里取最近 N 轮对话原文，作为参考附给摘要器。默认 1 轮；0 = 不附加自动参考。只从被压缩的区间里取，不会把 DSH 原样保留的尾巴重复附上。仅在「压缩意图注入」开启时生效。',
        subagentCompactToolLabel: '压缩意图注入：子代理压缩工具',
        subagentCompactToolDesc: '开启后，主模型（父代理）多一个 compact_subagent 工具：可为指定子代理发起带保留意图的特殊压缩——与 /compact-sp 相同的意图注入，只是由主模型写给子代理。子代理的自动压缩仍照常被档位拦截，这个工具不会放行自动压缩。默认开启；关闭后工具不可用，已排队的意图也不再执行。仅在「压缩意图注入」开启时生效。',
        selfCompactNeverAutoApproveLabel: '压缩意图注入：审批策略为 never 时自动放行模型的特殊压缩申请',
        selfCompactNeverAutoApproveDesc: '控制会话审批策略为 never（从不询问审批）时，模型通过 request_special_compaction 发起特殊压缩申请的实际行为：开启时审批直接通过（插件自行写入 approval/asked + approval/decided 审计对），特殊压缩随即执行；关闭时审批直接拒绝（与审批服务在 never 策略下的确定性行为一致）。策略为 ask 时无论此开关如何都走正常审批流程。仅在「压缩意图注入」开启时生效。',
        selfCompactToolLabel: '压缩意图注入：模型自主申请特殊压缩工具',
        selfCompactToolDesc: '开启后，主模型（父代理）多一个 request_special_compaction 工具：可对自己的会话发起带保留意图的特殊压缩（与 /compact-sp 相同的意图注入）。默认开启；关闭后工具不可用，已持有旧定义的调用会返回「已关闭」。仅在「压缩意图注入」开启时生效。当该开关和「最终防线」功能一同开启，且当前路由的生效配置也开启了最终防线时，特殊压缩工具描述新增一句「上下文余量不足时应优先完成交接，随后尝试调用该工具来主导压缩方向」。',
        profilesLabel: '多配置（按模型路由应用不同压缩设置）',
        profilesDesc: '每个配置用路由令牌命中模型：* 匹配任意路由；不含 / 的令牌匹配该 provider 下全部模型；含 / 的令牌精确匹配 provider/model。优先级 精确 > provider > 通配：同一路由命中多个配置时取最高优先级者，同优先级并列即冲突——该会话回退 DSH 原生压缩，并在下方显示警示（不阻断保存）。命中的会话在会话创建时（或插件重载时）套用这里的覆盖项，未填字段及未命中时跟随全局。命名配置可在「自定义配置」页覆盖全部设置项，本页编辑器覆盖常用项。命名配置最多 4 个（含全局配置共 5 组）。配置改动只影响新对话或重载后的会话。子代理会话在「子代理会话豁免」开启时不会应用这里的配置。',
        profilesEmpty: '还没有配置。点击「新增配置」为特定模型单独设置压缩控制。',
        profileAdd: '新增配置',
        profileRemove: '删除',
        profileDefaultName: '新配置 {n}',
        profileNameLabel: '配置名称',
        profileModelsLabel: '模型路由（*、provider 或 provider/model）',
        profileModelsDesc: '逗号或空格分隔，大小写不敏感：* 匹配任意路由；不含 / 的令牌匹配该 provider 下全部模型；含 / 的令牌精确匹配 provider/model。优先级 精确 > provider > 通配；留空 = 该配置永不命中。',
        profileOverridesLabel: '覆盖项（未设置 = 跟随全局）',
        profileFollowGlobal: '跟随全局',
        profileOverrideTier: '档位',
        profileOverrideSpareOverflow: '溢出兜底放行',
        profileOverrideOverflowTakeover: '溢出接管',
        profileOverridePromptBar: '拦截提示条',
        profileOverrideGuidedCompaction: '压缩意图注入',
        profileOverrideSubagentCompactTool: '子代理压缩工具',
        profileOverrideSelfCompactNeverAutoApprove: 'never 自动放行',
        profileOverrideSelfCompactTool: '自主特殊压缩工具',
        profileOverrideAutoResume: '自动恢复',
        profileOverrideWarmup: '无感预热',
        profileOverrideContextAware: '上下文感知',
        profileOverrideFinalDefense: '最终防线',
        profileConflictBanner: '配置冲突警示：以下令牌同时出现在多个配置中，命中这些路由（且无更高优先级配置）的会话将回退 DSH 原生压缩（保存不受影响）：{tokens}',
        tabQuick: '快速配置（精简）',
        tabCustom: '自定义配置（详细）',
        quickReminder: '模型名没有命中任何配置时将跟随全局配置',
        currentConfigLabel: '当前修改的配置',
        globalConfigLabel: '全局配置',
        currentConfigDesc: '选择要修改的配置：全局配置，或快速配置页里保存过的命名配置。命名配置的每一项直接显示当前生效值（自己的覆盖；未覆盖时显示全局值），修改任意一项即写为该配置的覆盖；「重置回跟随全局」可清除这项覆盖。',
        resetToGlobal: '重置回跟随全局',
        resetToGlobalTitle: '清除该配置里的这项覆盖，重新跟随全局配置',
        groupTierTitle: '档位治理',
        groupOverflowTitle: '溢出与接管',
        groupInjectionTitle: '压缩意图注入',
        groupAutoResumeTitle: '截断自动恢复',
        groupWarmupTitle: '无感预热',
        groupContextTitle: '上下文感知',
        groupFinalDefenseTitle: '最终防线',
        groupOutputGuardTitle: '输出预算守门',
        groupMiscTitle: '其它',
        profileLimitReached: '命名配置最多 {n} 个（含全局配置共 5 组）。要新增请先删除一个。',
        warmupIdleMsLabel: '压缩结束后预热延迟',
        warmupIdleMsDesc: '压缩结束后再等多久才发起预热；这段时间内若你已经开始新一轮，就跳过预热，不跟引擎抢时间。默认 3000ms。',
        warmupAwaitMaxMsLabel: '下一轮请求的预热等待上限',
        warmupAwaitMaxMsDesc: '下一轮请求最多等预热完成多久；超时即放行（不中止预热）。默认 60000ms。',
        barRefuseBtn: '拒绝压缩',
        barQuiet3Btn: '三回合内不再询问',
        barQuietForeverBtn: '不再询问',
        whyTemporary: '临时拒绝',
        whyTemporaryLeft: '临时拒绝（还剩{n}回合）',
        whyForbid: '禁止',
        whyForbidOverflow: '禁止（含溢出兜底）',
        whyLinkHold: '等待精简结果落盘（联动保持）',
        whyManual: '手动拒绝',
        whyTierSwitch: '占用率 ≥90%，已切为手动拒绝',
      },
    }

    var rowStyle = { display: 'flex', flexDirection: 'column', gap: '4px', padding: '10px 0' }
    var labelStyle = { fontSize: '13px', fontWeight: 600 }
    var hintStyle = { fontSize: '12px', opacity: 0.7, lineHeight: 1.5 }
    var inputStyle = {
      width: '100%',
      boxSizing: 'border-box',
      padding: '6px 8px',
      fontSize: '13px',
      borderRadius: '6px',
      border: '1px solid rgba(128,128,128,0.35)',
      background: 'transparent',
      color: 'inherit',
    }

    var h = React.createElement

    /** 数字输入提交（纯函数，测试直用）：解析并校验范围；非法/越界 → undefined（调用方回滚显示）。 */
    function normalizeNumberInput(raw, min, max) {
      var parsed = Number(String(raw ?? '').trim())
      if (!Number.isFinite(parsed)) return undefined
      var low = Number.isFinite(min) ? min : -Infinity
      var high = Number.isFinite(max) ? max : Infinity
      if (parsed < low || parsed > high) return undefined
      return parsed
    }

    /** One labelled field with a reset-to-default action. */
    function Field(props) {
      // 受控输入要有草稿态：onChange 更新草稿、onBlur 校验提交（越界/非法回滚显示）
      var draft = React.useState(String(props.value ?? ''))
      var text = draft[0]
      var setText = draft[1]
      React.useEffect(function () {
        setText(String(props.value ?? ''))
      }, [props.value])
      var control
      if (props.type === 'switch') {
        control = h(
          'button',
          {
            type: 'button',
            role: 'switch',
            'aria-checked': props.value === true,
            'aria-label': props.label,
            disabled: props.disabled === true,
            onClick: function () {
              props.onCommit(props.value !== true)
            },
            style: Object.assign({}, inputStyle, {
              width: 'auto',
              minWidth: '72px',
              cursor: 'pointer',
              fontWeight: 600,
            }),
          },
          props.value === true ? props.onLabel : props.offLabel,
        )
      } else if (props.type === 'select') {
        control = h(
          'select',
          {
            value: String(props.value ?? ''),
            disabled: props.disabled,
            'aria-label': props.label,
            style: inputStyle,
            onChange: function (event) {
              props.onCommit(event.currentTarget.value)
            },
          },
          (props.options ?? []).map(function (opt) {
            return h('option', { value: opt.value }, opt.label)
          }),
        )
      } else {
        control = h('input', {
          type: props.type === 'number' ? 'number' : 'text',
          step: props.type === 'number' ? (props.step ?? 'any') : undefined,
          min: props.type === 'number' ? props.min : undefined,
          max: props.type === 'number' ? props.max : undefined,
          value: text,
          disabled: props.disabled,
          'aria-label': props.label,
          style: inputStyle,
          onChange: function (event) {
            setText(event.currentTarget.value)
          },
          onBlur: function () {
            if (props.type === 'number') {
              var next = normalizeNumberInput(text, props.min, props.max)
              if (next === undefined) {
                setText(String(props.value ?? ''))
                return
              }
              props.onCommit(next)
              return
            }
            props.onCommit(text)
          },
          onKeyDown: function (event) {
            if (event.key === 'Enter') event.currentTarget.blur()
          },
        })
      }
      return h(
        'div',
        { style: rowStyle },
        h('div', { style: labelStyle }, props.label),
        props.description ? h('div', { style: hintStyle }, props.description) : null,
        h(
          'div',
          { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
          control,
          h(
            'button',
            {
              type: 'button',
              disabled: props.disabled || props.overridden !== true,
              title: props.resetTitle,
              onClick: function () {
                props.onReset()
              },
              style: Object.assign({}, inputStyle, {
                width: 'auto',
                cursor: props.overridden === true ? 'pointer' : 'default',
                opacity: props.overridden === true ? 1 : 0.45,
              }),
            },
            props.resetLabel,
          ),
        ),
      )
    }

    /* ------------------------------------------------------------------ */
    /* 0.6.4 设置页：分页 / 折叠组 / 自定义页全量设置项（Q-E 生效值显示）          */
    /* ------------------------------------------------------------------ */

    var tabRowStyle = { display: 'flex', gap: '8px', flexWrap: 'wrap', padding: '2px 0 4px' }
    function tabButtonStyle(active) {
      return Object.assign({}, inputStyle, {
        width: 'auto',
        cursor: 'pointer',
        fontWeight: active ? 700 : 400,
        background: active ? 'rgba(110,150,235,0.22)' : 'transparent',
        borderColor: active ? 'rgba(110,150,235,0.65)' : 'rgba(128,128,128,0.35)',
      })
    }
    var configTargetStyle = {
      display: 'flex',
      flexDirection: 'column',
      gap: '4px',
      padding: '10px 12px',
      borderRadius: '6px',
      border: '1px solid rgba(128,128,128,0.3)',
    }
    var drawerGroupStyle = {
      display: 'flex',
      flexDirection: 'column',
      padding: '0 10px',
      borderRadius: '6px',
      border: '1px solid rgba(128,128,128,0.3)',
    }
    var drawerHeaderStyle = {
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      width: '100%',
      padding: '8px 0',
      border: 'none',
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
      textAlign: 'left',
      fontSize: '13px',
      fontWeight: 600,
    }
    var drawerTitleStyle = { flex: '0 0 auto' }
    var drawerSummaryStyle = {
      marginLeft: 'auto',
      fontSize: '12px',
      fontWeight: 400,
      opacity: 0.7,
      textAlign: 'right',
    }
    var drawerBodyStyle = { display: 'flex', flexDirection: 'column', gap: '2px', paddingBottom: '8px' }

    /**
     * One collapsible group inside the settings card (perm-gate DrawerGroup pattern):
     * section > button header (aria-expanded / aria-controls + chevron that rotates when
     * open + title + live state summary) and a body rendered only while expanded. The
     * header summary tells the state without opening the group.
     */
    function DrawerGroup(props) {
      var init = React.useState(false)
      var open = init[0] === true
      var setOpen = init[1]
      var toggle = function () {
        setOpen(!open)
      }
      return h(
        'section',
        { style: drawerGroupStyle },
        h(
          'button',
          {
            type: 'button',
            'aria-expanded': open,
            'aria-controls': props.id,
            onClick: toggle,
            style: drawerHeaderStyle,
          },
          h(
            'svg',
            {
              width: 14,
              height: 14,
              viewBox: '0 0 16 16',
              'aria-hidden': true,
              style: {
                flex: '0 0 auto',
                transition: 'transform 0.16s',
                transform: open ? 'rotate(180deg)' : 'none',
              },
            },
            h('path', {
              d: 'M4 6l4 4 4-4',
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: '1.5',
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
            }),
          ),
          h('span', { style: drawerTitleStyle }, props.title),
          props.summary !== undefined && props.summary !== ''
            ? h('span', { style: drawerSummaryStyle }, props.summary)
            : h('span', { 'aria-hidden': true, style: { flex: '1 1 auto' } }),
        ),
        open ? h('div', { id: props.id, style: drawerBodyStyle }, props.children) : null,
      )
    }

    /**
     * 自定义配置页可覆盖的全部设置项（0.6.4）：除 profiles 自身、subagentExempt（仅全局，Q-D）
     * 与三个已废弃的“生效模型”字段（Q-B：UI 隐藏、不再门控）外的全部 volatile 键，共 24 项。
     * kind: select / switch / number / text；boolMode: 'true'（仅字面 true 开启）或
     * 'notFalse'（仅字面 false 关闭）。default 为字段缺省值；min/max/step 供数字输入校验。
     */
    var SETTING_FIELDS = [
      {
        key: 'tier', kind: 'select', labelKey: 'tierLabel', descKey: 'tierDesc', default: 'off',
        options: [
          { value: 'off', labelKey: 'tierOff' },
          { value: 'temporary', labelKey: 'tierTemporary' },
          { value: 'manual', labelKey: 'tierManual' },
          { value: 'forbid', labelKey: 'tierForbid' },
        ],
      },
      { key: 'promptBar', kind: 'switch', boolMode: 'notFalse', labelKey: 'promptBarLabel', descKey: 'promptBarDesc' },
      { key: 'spareOverflow', kind: 'switch', boolMode: 'true', labelKey: 'spareOverflowLabel', descKey: 'spareOverflowDesc' },
      { key: 'overflowTakeover', kind: 'switch', boolMode: 'true', labelKey: 'overflowTakeoverLabel', descKey: 'overflowTakeoverDesc' },
      { key: 'guidedCompaction', kind: 'switch', boolMode: 'true', labelKey: 'guidedCompactionLabel', descKey: 'guidedCompactionDesc' },
      { key: 'guidedKeepRounds', kind: 'number', min: 0, max: 20, step: 1, default: 1, labelKey: 'guidedKeepRoundsLabel', descKey: 'guidedKeepRoundsDesc' },
      { key: 'subagentCompactTool', kind: 'switch', boolMode: 'notFalse', labelKey: 'subagentCompactToolLabel', descKey: 'subagentCompactToolDesc' },
      { key: 'selfCompactNeverAutoApprove', kind: 'switch', boolMode: 'true', labelKey: 'selfCompactNeverAutoApproveLabel', descKey: 'selfCompactNeverAutoApproveDesc' },
      { key: 'selfCompactTool', kind: 'switch', boolMode: 'notFalse', labelKey: 'selfCompactToolLabel', descKey: 'selfCompactToolDesc' },
      {
        key: 'autoResume', kind: 'select', labelKey: 'autoResumeLabel', descKey: 'autoResumeDesc', default: 'off',
        options: [
          { value: 'off', labelKey: 'autoResumeOff' },
          { value: 'continue', labelKey: 'autoResumeContinue' },
          { value: 'recover', labelKey: 'autoResumeRecover' },
        ],
      },
      { key: 'autoResumeMax', kind: 'number', min: 1, max: 9, step: 1, default: 2, labelKey: 'autoResumeMaxLabel', descKey: 'autoResumeMaxDesc' },
      { key: 'autoResumeMinTail', kind: 'number', min: 0, step: 1024, default: 8192, labelKey: 'autoResumeMinTailLabel', descKey: 'autoResumeMinTailDesc' },
      { key: 'warmup', kind: 'switch', boolMode: 'true', labelKey: 'warmupLabel', descKey: 'warmupDesc' },
      { key: 'warmupIdleMs', kind: 'number', min: 0, step: 500, default: 3000, labelKey: 'warmupIdleMsLabel', descKey: 'warmupIdleMsDesc' },
      { key: 'warmupAwaitMaxMs', kind: 'number', min: 0, step: 5000, default: 60000, labelKey: 'warmupAwaitMaxMsLabel', descKey: 'warmupAwaitMaxMsDesc' },
      { key: 'contextAware', kind: 'switch', boolMode: 'true', labelKey: 'contextAwareLabel', descKey: 'contextAwareDesc' },
      { key: 'contextAwareTool', kind: 'switch', boolMode: 'notFalse', labelKey: 'contextAwareToolLabel', descKey: 'contextAwareToolDesc' },
      { key: 'contextAwareNote', kind: 'text', default: '', labelKey: 'contextAwareNoteLabel', descKey: 'contextAwareNoteDesc' },
      { key: 'finalDefense', kind: 'switch', boolMode: 'true', labelKey: 'finalDefenseLabel', descKey: 'finalDefenseDesc' },
      { key: 'finalDefensePercent', kind: 'number', min: 0, max: 100, step: 1, default: 0, labelKey: 'finalDefensePercentLabel', descKey: 'finalDefensePercentDesc' },
      { key: 'finalDefenseTokens', kind: 'number', min: 0, step: 1, default: 0, labelKey: 'finalDefenseTokensLabel', descKey: 'finalDefenseTokensDesc' },
      { key: 'finalDefenseNote', kind: 'text', default: '', labelKey: 'finalDefenseNoteLabel', descKey: 'finalDefenseNoteDesc' },
      {
        key: 'outputGuard', kind: 'select', labelKey: 'outputGuardLabel', descKey: 'outputGuardDesc', default: 'auto',
        options: [
          { value: 'auto', labelKey: 'outputGuardAuto' },
          { value: 'off', labelKey: 'outputGuardOff' },
        ],
      },
      { key: 'revealAhead', kind: 'number', min: 0.02, max: 0.95, step: 0.01, default: 0.2, labelKey: 'revealAheadLabel', descKey: 'revealAheadDesc' },
    ]
    var SETTING_BY_KEY = {}
    for (var sfi = 0; sfi < SETTING_FIELDS.length; sfi++) SETTING_BY_KEY[SETTING_FIELDS[sfi].key] = SETTING_FIELDS[sfi]

    /** 该配置条目是否显式覆盖了字段（false / 0 / '' 都算覆盖；缺键或 undefined/null 不算）。纯函数，测试直用。 */
    function hasSettingOverride(entry, key) {
      if (entry === null || entry === undefined || typeof entry !== 'object') return false
      if (!Object.prototype.hasOwnProperty.call(entry, key)) return false
      return entry[key] !== undefined && entry[key] !== null
    }

    /**
     * 生效值（Q-E：自定义页直接显示，不显示“跟随全局”徽标）：命名配置显式覆盖优先，
     * 未覆盖取全局值，全局也没有则回退字段缺省值。entry 为 null 表示当前选中的是全局配置。
     * 返回按字段类型规范化的值（switch → boolean，number → number，select/text → 对应值）。纯函数，测试直用。
     */
    function settingEffectiveValue(globalValue, entry, def) {
      var source = globalValue !== null && typeof globalValue === 'object' ? globalValue : {}
      var raw = hasSettingOverride(entry, def.key) ? entry[def.key] : source[def.key]
      if (def.kind === 'switch') {
        if (def.boolMode === 'notFalse') return raw !== false
        return raw === true
      }
      if (def.kind === 'number') {
        if (raw === undefined || raw === null || raw === '') return def.default
        var num = Number(raw)
        return Number.isFinite(num) ? num : def.default
      }
      if (def.kind === 'select') {
        if (typeof raw === 'string' && raw !== '') {
          var opts = def.options || []
          for (var i = 0; i < opts.length; i++) {
            if (opts[i].value === raw) return raw
          }
        }
        return def.default
      }
      if (raw === undefined || raw === null) return def.default !== undefined ? def.default : ''
      return raw
    }

    /* ------------------------------------------------------------------ */
    /* 多配置（profiles）：按路由令牌（* / provider / provider/model）套用覆盖          */
    /* ------------------------------------------------------------------ */

    var profileCardStyle = {
      display: 'flex',
      flexDirection: 'column',
      gap: '8px',
      padding: '10px 12px',
      borderRadius: '6px',
      border: '1px solid rgba(128,128,128,0.3)',
    }
    var conflictBannerStyle = {
      padding: '8px 12px',
      fontSize: '12px',
      lineHeight: 1.6,
      borderRadius: '6px',
      border: '1px solid rgba(255,140,90,0.45)',
      borderLeft: '3px solid rgba(255,140,90,0.75)',
      background: 'rgba(255,140,90,0.07)',
    }

    /**
     * 多配置可覆盖的压缩控制族（Q1）：tier / spareOverflow / overflowTakeover / promptBar /
     * guidedCompaction 及四子项。未填 = 跟随全局（写回时删键，实际存 undefined）。
     */
    var PROFILE_LIMIT = 4

    /**
     * 快速配置（精简）编辑器可见的覆盖字段（0.6.4）：tier / spareOverflow / overflowTakeover /
     * promptBar / guidedCompaction 及三子项 + autoResume / warmup / contextAware / finalDefense。
     * 未填 = 跟随全局（写回时删键，实际存 undefined）。guidedKeepRounds 已从精简编辑器移除
     * （自定义配置页仍可逐项覆盖）；自定义页覆盖全部 24 项，见上面的 SETTING_FIELDS。
     */
    var PROFILE_OVERRIDE_FIELDS = [
      {
        key: 'tier',
        kind: 'string',
        labelKey: 'profileOverrideTier',
        options: [
          { value: 'off', labelKey: 'tierOff' },
          { value: 'temporary', labelKey: 'tierTemporary' },
          { value: 'manual', labelKey: 'tierManual' },
          { value: 'forbid', labelKey: 'tierForbid' },
        ],
      },
      { key: 'spareOverflow', kind: 'boolean', labelKey: 'profileOverrideSpareOverflow' },
      { key: 'overflowTakeover', kind: 'boolean', labelKey: 'profileOverrideOverflowTakeover' },
      { key: 'promptBar', kind: 'boolean', labelKey: 'profileOverridePromptBar' },
      { key: 'guidedCompaction', kind: 'boolean', labelKey: 'profileOverrideGuidedCompaction' },
      { key: 'subagentCompactTool', kind: 'boolean', labelKey: 'profileOverrideSubagentCompactTool' },
      { key: 'selfCompactNeverAutoApprove', kind: 'boolean', labelKey: 'profileOverrideSelfCompactNeverAutoApprove' },
      { key: 'selfCompactTool', kind: 'boolean', labelKey: 'profileOverrideSelfCompactTool' },
      {
        key: 'autoResume',
        kind: 'string',
        labelKey: 'profileOverrideAutoResume',
        options: [
          { value: 'off', labelKey: 'autoResumeOff' },
          { value: 'continue', labelKey: 'autoResumeContinue' },
          { value: 'recover', labelKey: 'autoResumeRecover' },
        ],
      },
      { key: 'warmup', kind: 'boolean', labelKey: 'profileOverrideWarmup' },
      { key: 'contextAware', kind: 'boolean', labelKey: 'profileOverrideContextAware' },
      { key: 'finalDefense', kind: 'boolean', labelKey: 'profileOverrideFinalDefense' },
    ]

    /** profiles 快照 → 对象数组（非数组/非对象元素按空条目处理，避免编辑器崩）。纯函数，测试直用。 */
    function normalizeProfileEntries(raw) {
      if (!Array.isArray(raw)) return []
      var out = []
      for (var i = 0; i < raw.length; i++) {
        var entry = raw[i]
        out.push(entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {})
      }
      return out
    }

    /** models 字符串 → 令牌数组（逗号/空格分隔，trim + 小写，空令牌忽略）。纯函数，测试直用。 */
    function profileModelTokens(raw) {
      if (typeof raw !== 'string') return []
      var parts = raw.split(/[\s,]+/)
      var out = []
      for (var i = 0; i < parts.length; i++) {
        var token = parts[i].trim().toLowerCase()
        if (token !== '') out.push(token)
      }
      return out
    }

    /**
     * 检测同一令牌出现在多个配置中（大小写不敏感；0.6.5 起令牌三档：* 通配、
     * 不含 / 的 provider 前缀、含 / 的 provider/model 精确——三档都可能是同档并列的一方）。
     * 只统计有效令牌：*、无 / 的非空串（provider 前缀）、/ 两侧非空的串（provider/model）；
     * 以 / 开头或以 / 结尾的残缺令牌永不命中，不产生假警示。
     * 名称留空的条目宿主不会当作有效配置，这里同样跳过。纯函数，测试直用。
     * 返回 [{ token, names: [配置名...] }]（按首次出现顺序）。
     */
    function duplicateProfileTokens(raw) {
      var entries = normalizeProfileEntries(raw)
      var byToken = {}
      var order = []
      for (var i = 0; i < entries.length; i++) {
        var entry = entries[i]
        var name = typeof entry.name === 'string' ? entry.name.trim() : ''
        if (name === '') continue
        var tokens = profileModelTokens(entry.models)
        var seenHere = {}
        for (var j = 0; j < tokens.length; j++) {
          var token = tokens[j]
          var slash = token.indexOf('/')
          // 有效令牌：*（无 /）、不含 / 的 provider 前缀、/ 两侧非空的 provider/model。
          // 以 / 开头或以 / 结尾的残缺令牌永不命中，不产生假警示。
          var valid = slash < 0 || (slash > 0 && slash < token.length - 1)
          if (!valid) continue
          if (seenHere[token] === true) continue
          seenHere[token] = true
          if (!byToken[token]) {
            byToken[token] = { token: token, names: [] }
            order.push(token)
          }
          byToken[token].names.push(name)
        }
      }
      var conflicts = []
      for (var k = 0; k < order.length; k++) {
        var info = byToken[order[k]]
        if (info.names.length > 1) conflicts.push(info)
      }
      return conflicts
    }

    /** 冲突列表 → 横幅占位文本：token（配置 A / 配置 B），多条用逗号分隔。纯函数，测试直用。 */
    function formatProfileConflicts(conflicts) {
      var parts = []
      for (var i = 0; i < conflicts.length; i++) {
        parts.push(conflicts[i].token + ' (' + conflicts[i].names.join(' / ') + ')')
      }
      return parts.join(', ')
    }

    /** 配置条目 + 覆盖字段 → 下拉显示值（未覆盖 = ''）。纯函数，测试直用。 */
    function profileOverrideSelectValue(entry, field) {
      var raw = entry && typeof entry === 'object' ? entry[field.key] : undefined
      if (raw === undefined || raw === null) return ''
      if (field.kind === 'boolean') return raw === true ? 'true' : (raw === false ? 'false' : '')
      if (field.kind === 'number') return typeof raw === 'number' && isFinite(raw) ? String(raw) : ''
      return typeof raw === 'string' ? raw : ''
    }

    /** 覆盖字段的下拉选项：首项固定「跟随全局」（值 ''），其余按字段类型展开。纯函数，测试直用。 */
    function profileOverrideOptions(field, t) {
      var options = [{ value: '', label: t('profileFollowGlobal') }]
      if (field.kind === 'boolean') {
        options.push({ value: 'true', label: t('outputGuardAuto') })
        options.push({ value: 'false', label: t('outputGuardOff') })
      } else if (field.kind === 'number') {
        var low = Number.isFinite(field.min) ? field.min : 0
        var high = Number.isFinite(field.max) ? field.max : 20
        for (var n = low; n <= high; n++) options.push({ value: String(n), label: String(n) })
      } else {
        for (var i = 0; i < field.options.length; i++) {
          options.push({ value: field.options[i].value, label: t(field.options[i].labelKey) })
        }
      }
      return options
    }

    /**
     * 把下拉的字符串值写回配置条目：'' = 跟随全局（删键，实际存 undefined）；
     * 布尔写回 true/false，数字写回 number（非法值按跟随全局），其余写回字符串。纯函数，测试直用。
     */
    function applyProfileOverride(entry, field, raw) {
      var next = Object.assign({}, entry && typeof entry === 'object' ? entry : {})
      if (raw === '' || raw === undefined || raw === null) {
        delete next[field.key]
        return next
      }
      if (field.kind === 'boolean') {
        next[field.key] = raw === true || raw === 'true'
        return next
      }
      if (field.kind === 'number') {
        var num = Number(raw)
        if (!isFinite(num)) delete next[field.key]
        else next[field.key] = num
        return next
      }
      next[field.key] = String(raw)
      return next
    }

    /** 新增配置的默认名称：词典模板（新配置 {n}），跳过已占用名称。纯函数，测试直用。 */
    function nextProfileName(entries, t) {
      var used = {}
      for (var i = 0; i < entries.length; i++) {
        if (entries[i] && typeof entries[i].name === 'string') used[entries[i].name.trim()] = true
      }
      var candidate = ''
      // 退化词典（测试绑定 key、没有 {n} 占位符）时模板每次相同：设上限防止死循环。
      for (var n = 1; n <= 999; n++) {
        candidate = String(t('profileDefaultName')).replace('{n}', String(n))
        if (used[candidate] !== true) return candidate
      }
      return candidate + ' ' + String(entries.length + 1)
    }

    /** 单条多配置：名称/模型路由沿用受控草稿 + 失焦提交；覆盖项下拉切换即写回。 */
    function ProfileRow(props) {
      var t = props.t
      var entry = props.entry && typeof props.entry === 'object' ? props.entry : {}
      var disabled = props.disabled === true
      var nameRef = React.useState(typeof entry.name === 'string' ? entry.name : '')
      var nameDraft = nameRef[0]
      var setNameDraft = nameRef[1]
      var modelsRef = React.useState(typeof entry.models === 'string' ? entry.models : '')
      var modelsDraft = modelsRef[0]
      var setModelsDraft = modelsRef[1]
      React.useEffect(function () {
        setNameDraft(typeof entry.name === 'string' ? entry.name : '')
      }, [entry.name])
      React.useEffect(function () {
        setModelsDraft(typeof entry.models === 'string' ? entry.models : '')
      }, [entry.models])
      var commitName = function (event) {
        var raw = event && event.currentTarget && typeof event.currentTarget.value === 'string'
          ? event.currentTarget.value
          : nameDraft
        var next = raw.trim()
        // 名称必填非空：清空后失焦回滚为已保存的名称，不写入空名。
        if (next === '') {
          setNameDraft(typeof entry.name === 'string' ? entry.name : '')
          return
        }
        setNameDraft(next)
        if (next !== (typeof entry.name === 'string' ? entry.name : '')) {
          props.onReplace(Object.assign({}, entry, { name: next }))
        }
      }
      var commitModels = function (event) {
        var raw = event && event.currentTarget && typeof event.currentTarget.value === 'string'
          ? event.currentTarget.value
          : modelsDraft
        setModelsDraft(raw)
        if (raw !== (typeof entry.models === 'string' ? entry.models : '')) {
          props.onReplace(Object.assign({}, entry, { models: raw }))
        }
      }
      var onEnterBlur = function (event) {
        if (!event || event.key !== 'Enter') return
        if (event.currentTarget && typeof event.currentTarget.blur === 'function') event.currentTarget.blur()
      }
      var overrideFields = PROFILE_OVERRIDE_FIELDS.map(function (field) {
        return h(
          'div',
          { key: field.key, style: { display: 'flex', flexDirection: 'column', gap: '2px', flex: '1 1 130px', minWidth: '130px' } },
          h('div', { style: { fontSize: '11px', opacity: 0.75 } }, t(field.labelKey)),
          h(
            'select',
            {
              'aria-label': t(field.labelKey),
              value: profileOverrideSelectValue(entry, field),
              disabled: disabled,
              style: Object.assign({}, inputStyle, { padding: '4px 6px', fontSize: '12px' }),
              onChange: function (event) {
                props.onReplace(applyProfileOverride(entry, field, event.currentTarget.value))
              },
            },
            profileOverrideOptions(field, t).map(function (opt) {
              return h('option', { value: opt.value }, opt.label)
            }),
          ),
        )
      })
      return h(
        'div',
        { className: 'refuse-compaction-profile', style: profileCardStyle },
        h(
          'div',
          { key: 'head', style: { display: 'flex', gap: '8px', alignItems: 'flex-end', flexWrap: 'wrap' } },
          h(
            'div',
            { key: 'name', style: { display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 180px', minWidth: '160px' } },
            h('div', { style: labelStyle }, t('profileNameLabel')),
            h('input', {
              type: 'text',
              'aria-label': t('profileNameLabel'),
              value: nameDraft,
              disabled: disabled,
              style: inputStyle,
              onChange: function (event) { setNameDraft(event.currentTarget.value) },
              onBlur: commitName,
              onKeyDown: onEnterBlur,
            }),
          ),
          h(
            'div',
            { key: 'models', style: { display: 'flex', flexDirection: 'column', gap: '4px', flex: '2 1 260px', minWidth: '220px' } },
            h('div', { style: labelStyle }, t('profileModelsLabel')),
            h('input', {
              type: 'text',
              'aria-label': t('profileModelsLabel'),
              placeholder: t('profileModelsDesc'),
              value: modelsDraft,
              disabled: disabled,
              style: inputStyle,
              onChange: function (event) { setModelsDraft(event.currentTarget.value) },
              onBlur: commitModels,
              onKeyDown: onEnterBlur,
            }),
          ),
          h(
            'button',
            {
              key: 'remove',
              type: 'button',
              'aria-label': t('profileRemove'),
              disabled: disabled,
              onClick: props.onRemove,
              style: Object.assign({}, inputStyle, { width: 'auto', cursor: disabled ? 'default' : 'pointer' }),
            },
            t('profileRemove'),
          ),
        ),
        h('div', { key: 'overridesLabel', style: hintStyle }, t('profileOverridesLabel')),
        h('div', { key: 'overrides', style: { display: 'flex', flexWrap: 'wrap', gap: '8px' } }, overrideFields),
      )
    }

    /**
     * 多配置编辑器：列表 + 增/删/改名 + 压缩控制族覆盖 + 重复令牌警示横幅。
     * 每次编辑都写回整个数组（Section 里走 form.set('profiles', next)）；警示只提示不阻断保存。
     */
    function ProfilesEditor(props) {
      var t = props && typeof props.t === 'function' ? props.t : function (key) { return key }
      var entries = normalizeProfileEntries(props && props.value)
      var writable = props && props.writable === true
      var onChange = props && typeof props.onChange === 'function' ? props.onChange : function () {}
      var conflicts = duplicateProfileTokens(entries)
      var atLimit = entries.length >= PROFILE_LIMIT
      var children = [
        h('div', { key: 'label', style: labelStyle }, t('profilesLabel')),
        h('div', { key: 'desc', style: hintStyle }, t('profilesDesc')),
      ]
      if (conflicts.length > 0) {
        children.push(h(
          'div',
          {
            key: 'conflict',
            role: 'alert',
            'aria-label': t('profileConflictBanner'),
            style: conflictBannerStyle,
          },
          String(t('profileConflictBanner')).replace('{tokens}', formatProfileConflicts(conflicts)),
        ))
      }
      if (entries.length === 0) {
        children.push(h('div', { key: 'empty', style: hintStyle }, t('profilesEmpty')))
      } else {
        children.push(h(
          'div',
          { key: 'rows', style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
          entries.map(function (entry, index) {
            return h(ProfileRow, {
              key: 'profile-' + index,
              index: index,
              entry: entry,
              t: t,
              disabled: !writable,
              onReplace: function (nextEntry) {
                onChange(entries.map(function (e, i) { return i === index ? nextEntry : e }))
              },
              onRemove: function () {
                onChange(entries.filter(function (_, i) { return i !== index }))
              },
            })
          }),
        ))
      }
      if (atLimit) {
        children.push(h(
          'div',
          { key: 'limit', style: hintStyle, role: 'status' },
          String(t('profileLimitReached')).replace('{n}', String(PROFILE_LIMIT)),
        ))
      }
      children.push(h(
        'button',
        {
          key: 'add',
          type: 'button',
          'aria-label': t('profileAdd'),
          disabled: !writable || atLimit,
          style: Object.assign({}, inputStyle, {
            width: 'auto',
            cursor: writable && !atLimit ? 'pointer' : 'default',
            opacity: writable && !atLimit ? 1 : 0.45,
            fontWeight: 600,
          }),
          onClick: function () {
            if (!writable || atLimit) return
            onChange(entries.concat([{ name: nextProfileName(entries, t), models: '' }]))
          },
        },
        t('profileAdd'),
      ))
      return h(
        'div',
        {
          'aria-label': t('profilesLabel'),
          style: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '10px 0' },
        },
        children,
      )
    }

    /* ------------------------------------------------------------------ */
    /* 对话内提示条：turnTail 扩展条 + 宿主 HTTP 状态查询 + 按钮动作          */
    /* （不写会话日志：unknown 非 ignorable 事件会被恢复校验器拒绝）           */
    /* ------------------------------------------------------------------ */

    var barBaseStyle = {
      margin: '2px 0',
      padding: '8px 12px',
      fontSize: '12px',
      lineHeight: 1.6,
      borderRadius: '6px',
      border: '1px solid rgba(255,140,90,0.45)',
      borderLeft: '3px solid rgba(255,140,90,0.75)',
      background: 'rgba(255,140,90,0.07)',
      display: 'flex',
      flexDirection: 'column',
      gap: '6px',
    }
    var btnRowStyle = { display: 'flex', gap: '8px', flexWrap: 'wrap' }
    var btnStyle = {
      padding: '3px 12px',
      fontSize: '12px',
      cursor: 'pointer',
      borderRadius: '6px',
      border: '1px solid rgba(128,128,128,0.4)',
      background: 'transparent',
      color: 'inherit',
    }

    /**
     * 拦截原因 → 本地化标签（纯函数，测试直用）。temporary 带"还剩N回合"：
     * N = expiresAtTurn − currentTurn + 1（含当前回合）。
     */
    function whyLabel(why, t, remaining) {
      if (why === 'temporary') {
        return Number.isFinite(remaining)
          ? String(t('whyTemporaryLeft')).replace('{n}', String(remaining))
          : t('whyTemporary')
      }
      if (why === 'forbid') return t('whyForbid')
      if (why === 'forbid-overflow') return t('whyForbidOverflow')
      if (why === 'link-hold') return t('whyLinkHold')
      if (why === 'manual-ask' || why === 'manual-repeat') return t('whyManual')
      if (why === 'tier-switch') return t('whyTierSwitch')
      return ''
    }

    /**
     * 临时拒绝剩余回合数（纯函数，测试直用）：以**事件自身回合**为基准冻结计算
     * （0.2.10）——中断回合不走 turn-stopping、currentTurn 停在死回合上，活口径
     * 会把"还剩2"跳成"还剩1"；事件口径 = 该回合当时的真实剩余（旧条不随轮询漂移）。
     */
    function temporaryRemaining(state) {
      var ev = state && state.event ? state.event : {}
      if (ev.why !== 'temporary') return undefined
      if (!Number.isFinite(ev.expiresAtTurn) || !Number.isFinite(ev.turn)) return undefined
      return Math.max(1, ev.expiresAtTurn - ev.turn)
    }

    /** 状态记录 → 提示条主文本（纯函数，测试直用）。 */
    function barText(state, t) {
      var ev = state && state.event ? state.event : {}
      var phase = state && state.phase ? state.phase : 'blocked'
      // 引导态：固定文案（提交后在摘要生成期间给忙碌文案，避免看起来像没反应）。
      if (phase === 'guide') {
        if (state && state.guide && state.guide.committing === true) return String(t('barGuideBusy'))
        return String(t('barGuide'))
      }
      // 自动恢复形态：不复述占用率，直接给出「第几次 / 上限」与是否压缩过。
      if (phase === 'resumed' || phase === 'recovered' || phase === 'exhausted') {
        var resumeKey = phase === 'recovered'
          ? 'barResumedCompressed'
          : (phase === 'exhausted' ? 'barResumeExhausted' : 'barResumed')
        var attempt = Number.isFinite(ev.attempt) ? ev.attempt : 1
        var max = Number.isFinite(ev.max) ? ev.max : 2
        return String(t(resumeKey)).replace('{n}', String(attempt)).replace('{max}', String(max))
      }
      var head
      // 溢出接管形态：固定文案（最近 k 轮原样保留 + 旧历史已压缩），不再报占用率。
      if (phase === 'takeover') {
        var lastOT = state && state.overflowTakeover && state.overflowTakeover.last
        var keepK = Number.isFinite(ev.keepRounds) ? ev.keepRounds : (lastOT && Number.isFinite(lastOT.keepRounds) ? lastOT.keepRounds : 0)
        return String(t('barTakeover')).replace('{k}', String(keepK))
      }
      if (phase === 'ask') head = t('barAsk')
      else if (phase === 'allowed') head = t('barAllowed')
      else if (phase === 'refused') head = t('barRefused')
      else if (phase === 'compacted') head = t('barCompacted')
      else if (phase === 'queued') head = t('barQueued')
      else if (phase === 'released') head = t('barReleased')
      else head = t('barBlocked')
      var parts = [head]
      var why = whyLabel(ev.why, t, temporaryRemaining(state))
      if (why !== '') parts.push(why)
      // 占用率优先取 state.json 的实时压力快照（每次轮询现算）；事件里冻结的
      // occupancy 只是拦截那一刻的旧读数，仅在快照缺失时作回退——否则上下文
      // 已压缩回落，提示条仍会显示上一轮的 100%。
      var occ = state && typeof state.occupancy === 'number' && isFinite(state.occupancy)
        ? state.occupancy
        : (typeof ev.occupancy === 'number' && isFinite(ev.occupancy) ? ev.occupancy : undefined)
      parts.push(occ === undefined || occ === null
        ? t('barOccupancyUnknown')
        : t('barOccupancy') + ' ' + Math.round(occ * 100) + '%')
      return parts.join(' · ')
    }

    /**
     * turnTail 提示条组件：props = owner {turn} + 注入 {sessionId} + locale t。
     * 按 (sessionId, turn) 轮询宿主状态查询（3s 间隔）；该回合有拦截事件才渲染。
     * ask 形态带四键（立即压缩/拒绝压缩/三回合内不再询问/不再询问）；blocked
     * 形态带「立即压缩」；忙碌/失败回落 → queued 形态（已批准下一检查点，无按钮）。
     */
    function RefusePromptBar(props) {
      var t = props && typeof props.t === 'function' ? props.t : function (key) { return key }
      var sessionId = ownerSession(props)
      var turn = ownerTurn(props)
      var stateRef = React.useState(undefined)
      var state = stateRef[0]
      var setState = stateRef[1]
      var noteRef = React.useState('')
      var note = noteRef[0]
      var setNote = noteRef[1]
      var pollRef = React.useRef(null)
      React.useEffect(function () {
        if (sessionId === undefined || turn === undefined) return undefined
        var disposed = false
        var timer = undefined
        var poll = function () {
          try {
            var url = '/refuse-compaction/state.json?sessionId=' + encodeURIComponent(String(sessionId)) + '&turn=' + encodeURIComponent(String(turn))
            fetch(url)
              .then(function (res) { return res.ok ? res.json() : null })
              .then(function (data) {
                if (disposed) return
                // 引导态同步：host 说还在引导（且没在提交压缩中、本地没交还过）→ 确保接管已发布；
                // 其余情况（已结束 / 正在压缩 / 本地刚按下开始压缩或取消）→ 撤下接管。
                applyGuideFromState(data, sessionId)
                if (!data || typeof data !== 'object' || data.promptBar === false) {
                  setState(function (current) { return current === undefined ? current : undefined })
                  return
                }
                if (!data.event || data.eventTurn !== turn) {
                  setState(function (current) { return current === undefined ? current : undefined })
                  return
                }
                setState(data)
                if (timer === undefined) timer = setInterval(poll, 3000)
              })
              .catch(function () {
                // 网络失败：保持现状，下个定时器再试
              })
          } catch (error) {
            // 装饰性功能，失败静默
          }
        }
        pollRef.current = poll
        poll()
        return function () {
          disposed = true
          pollRef.current = null
          if (timer !== undefined) clearInterval(timer)
        }
      }, [sessionId, turn])
      if (state === undefined || !state.event || state.eventTurn !== turn || state.promptBar === false) return null
      var act = function (path, extra, optimistic) {
        try {
          fetch('/refuse-compaction/' + path + '?sessionId=' + encodeURIComponent(String(sessionId)) + (extra ? '&' + extra : ''), { method: 'POST' })
            .then(function (res) { return res.ok ? res.json() : null })
            .then(function (data) {
              if (!data) return
              // 忙碌回落（v0.2.7）：queued = 批准已落到下一检查点，不再提示 busy；
              // 非手动档（批准无处落地）维持 barBusy 提示。
              if (path === 'compact-now' && data.busy === true && data.queued !== true) setNote(t('barBusy'))
              else setNote('')
              // 乐观更新：POST 链路有延迟，立即翻到预期形态，轮询确认真实值
              if (typeof optimistic === 'function') {
                setState(function (current) { return current ? optimistic(current, data) : current })
              }
              if (typeof pollRef.current === 'function') pollRef.current()
            })
            .catch(function () {
              // 装饰性功能，失败静默
            })
        } catch (error) {
          // 装饰性功能，失败静默
        }
      }
      // 「压缩意图注入」是否开启以服务端 state.json 为准：关时没有引导态、没有输入框接管，
      // 提示条按钮走旧的直接 compact-now 路径。
      var guideEnabled = !!(state.guide && state.guide.enabled === true)
      var guideCommitting = state.phase === 'guide' && guideEnabled && state.guide && state.guide.committing === true
      var canAllow = state.phase === 'ask'
      var canCompact = state.phase === 'ask' || state.phase === 'blocked' || state.phase === 'released'
      var canCancel = state.phase === 'guide' && guideEnabled && !guideCommitting
      var children = [h('div', { key: 'text' }, barText(state, t))]
      // 拦截计数（v0.2.7）：manual-repeat 静默拦截的可见化——ask 计 1，
      // ≥2 才显示（单独的 1 就是这条询问本身，不必复述）。
      if (typeof state.repeatCount === 'number' && state.repeatCount >= 2) {
        children.push(h('div', { key: 'repeat', style: hintStyle }, String(t('barRepeat')).replace('{n}', String(state.repeatCount))))
      }
      if (canAllow || canCompact || canCancel) {
        var buttons = []
        if (canCancel) {
          buttons.push(h('button', {
            key: 'cancel-guide',
            type: 'button',
            style: btnStyle,
            onClick: function () {
              try {
                // 先标记本地已释放：挡住「取消请求还没回来时旧轮询又把接管装回去」的竞态。
                releaseGuide(String(sessionId))
                fetch('/refuse-compaction/guide/cancel?sessionId=' + encodeURIComponent(String(sessionId)), { method: 'POST' })
                  .then(function (res) { return res.ok ? res.json() : null })
                  .then(function (data) {
                    if (!data || data.ok !== true) {
                      delete guideRuntime.released[String(sessionId)]
                      if (typeof pollRef.current === 'function') pollRef.current()
                      return
                    }
                    dropGuideInteraction(String(sessionId))
                    setNote('')
                    if (typeof pollRef.current === 'function') pollRef.current()
                  })
                  .catch(function () {
                    delete guideRuntime.released[String(sessionId)]
                    if (typeof pollRef.current === 'function') pollRef.current()
                  })
              } catch (error) {
                delete guideRuntime.released[String(sessionId)]
              }
            },
          }, t('barCancelBtn')))
        }
        if (canCompact) {
          buttons.push(h('button', {
            key: 'compact',
            type: 'button',
            style: btnStyle,
            onClick: function () {
              // 压缩意图注入开启（state.json guide.enabled=true）且有 uiSession 待交互通道：
              // 立即压缩 → 进入引导态、接管输入框，用户按发送键才真正压缩；否则（关闭/旧宿主）
              // 退回旧行为：直接 compact-now，不接管输入框。
              if (guideEnabled && hasGuideRuntime()) {
                try {
                  fetch('/refuse-compaction/guide/begin?sessionId=' + encodeURIComponent(String(sessionId)) + '&turn=' + encodeURIComponent(String(turn)), { method: 'POST' })
                    .then(function (res) { return res.ok ? res.json() : null })
                    .then(function (data) {
                      if (!data) return
                      if (data.ok !== true) { setNote(t('barBusy')); return }
                      setNote('')
                      delete guideRuntime.released[String(sessionId)]
                      ensureGuideInteraction(String(sessionId))
                      setState(function (current) {
                        return current ? Object.assign({}, current, { phase: 'guide', guide: { active: true, turn: turn, committing: false } }) : current
                      })
                    })
                    .catch(function () { /* 装饰性功能，失败静默 */ })
                } catch (error) { /* 装饰性功能，失败静默 */ }
                return
              }
              // 旧宿主退回直接 compact-now；带上提示条回合号，服务端据此只在「提问那一轮」记批准，
              // 不会把上一轮的压缩算到下一轮头上。
              act('compact-now', 'turn=' + encodeURIComponent(String(turn)), function (current, data) {
                if (data && data.ok === true) return Object.assign({}, current, { phase: 'compacted' })
                // 忙碌/失败回落：批准已落到下一检查点（手动档）
                if (data && data.queued === true) return Object.assign({}, current, { phase: 'queued' })
                return current
              })
            },
          }, t('barCompactBtn')))
        }
        if (canAllow) {
          buttons.push(h('button', {
            key: 'refuse',
            type: 'button',
            style: btnStyle,
            onClick: function () {
              act('refuse', undefined, function (current) {
                return Object.assign({}, current, { phase: 'refused' })
              })
            },
          }, t('barRefuseBtn')))
          buttons.push(h('button', {
            key: 'quiet3',
            type: 'button',
            style: btnStyle,
            onClick: function () {
              act('quiet', 'mode=temporary&turn=' + encodeURIComponent(String(turn)), function (current, data) {
                return Object.assign({}, current, {
                  phase: 'blocked',
                  event: Object.assign({}, current.event ?? {}, { why: 'temporary', expiresAtTurn: data ? data.expiresAtTurn : undefined }),
                })
              })
            },
          }, t('barQuiet3Btn')))
          buttons.push(h('button', {
            key: 'quiet-forever',
            type: 'button',
            style: btnStyle,
            onClick: function () {
              act('quiet', 'mode=forbid', function (current) {
                return Object.assign({}, current, {
                  phase: 'blocked',
                  event: Object.assign({}, current.event ?? {}, { why: 'forbid' }),
                })
              })
            },
          }, t('barQuietForeverBtn')))
        }
        children.push(h('div', { key: 'btns', style: btnRowStyle }, buttons))
      }
      if (note !== '') children.push(h('div', { key: 'note', style: hintStyle }, note))
      var calm = state.phase === 'allowed' || state.phase === 'refused' || state.phase === 'compacted' || state.phase === 'queued' || state.phase === 'released'
        || state.phase === 'resumed' || state.phase === 'recovered' || state.phase === 'exhausted'
        || state.phase === 'takeover'
      var style = calm
        ? Object.assign({}, barBaseStyle, {
          border: '1px solid rgba(128,128,128,0.3)',
          borderLeft: '3px solid rgba(128,128,128,0.4)',
          background: 'rgba(128,128,128,0.06)',
        })
        : barBaseStyle
      return h('div', {
        className: 'refuse-compaction-prompt-bar' + (state.phase === 'ask' ? ' ask' : ''),
        style: style,
      }, children)
    }

    /* ------------------------------------------------------------------ */
    /* F1 占用仪表 + F3 动画：距压缩点不足 revealAhead 时亮出的 turnTail 条    */
    /* ------------------------------------------------------------------ */

    /* ------------------------------------------------------------------ */
    /* 可引导压缩：接管输入框的 GuidedComposer                                */
    /* ------------------------------------------------------------------ */

    var guideCardStyle = {
      display: 'flex',
      flexDirection: 'column',
      gap: '8px',
      padding: '10px 12px',
      borderRadius: '12px',
      border: '1px solid rgba(128,128,128,0.4)',
      background: 'transparent',
      color: 'inherit',
    }
    var guideTextareaStyle = {
      width: '100%',
      boxSizing: 'border-box',
      minHeight: '48px',
      maxHeight: '240px',
      resize: 'vertical',
      border: 'none',
      outline: 'none',
      background: 'transparent',
      color: 'inherit',
      font: 'inherit',
      fontSize: '14px',
      lineHeight: 1.5,
      padding: 0,
    }
    var guideFooterStyle = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }
    var guideErrorStyle = { fontSize: '12px', color: 'rgba(220,100,70,0.95)' }
    var guideSendStyle = {
      padding: '4px 14px',
      fontSize: '13px',
      cursor: 'pointer',
      borderRadius: '6px',
      border: '1px solid rgba(128,128,128,0.4)',
      background: 'transparent',
      color: 'inherit',
      fontWeight: 600,
    }
    var guideCancelStyle = {
      padding: '4px 14px',
      fontSize: '13px',
      cursor: 'pointer',
      borderRadius: '6px',
      border: '1px solid rgba(128,128,128,0.4)',
      background: 'transparent',
      color: 'inherit',
    }

    /**
     * 引导压缩的输入框接管组件（conversation.composer chain 的当选项）。
     * 绑到宿主原生 InputState 草稿：用户从消息上「引用」的文字会以 Markdown 引用块
     * 进入同一份草稿；这里显示并可编辑它。按 Enter（不含 Shift）或点「开始压缩」
     * 把草稿作为 intent POST 给宿主，由宿主以额外压缩提示词执行压缩。
     */
    function GuidedComposer(props) {
      var t = props && typeof props.t === 'function' ? props.t : function (key) { return key }
      var matched = props && props.matched
      var sessionId = matched && matched.sessionId ? matched.sessionId : (props && props.sessionId)
      var inputActions = props && props.inputActions
      var useInput = props && typeof props.useInput === 'function' ? props.useInput : null
      var draft = ''
      if (useInput !== null) {
        draft = useInput(function (s) { return s && typeof s.draft === 'string' ? s.draft : '' })
      }
      var localRef = React.useState('')
      var localDraft = localRef[0]
      var setLocalDraft = localRef[1]
      var text = useInput !== null ? draft : localDraft
      var taRef = React.useRef(null)
      var composingRef = React.useRef(false)
      var submittedRef = React.useRef(false)
      var latestRef = React.useRef(text)

      React.useEffect(function () {
        if (taRef.current && typeof taRef.current.focus === 'function') {
          try { taRef.current.focus() } catch (error) { /* 自动聚焦失败无妨 */ }
        }
      }, [])

      var updateText = function (next) {
        latestRef.current = next
        if (inputActions && typeof inputActions.setDraft === 'function') inputActions.setDraft(next)
        else setLocalDraft(next)
      }
      var submit = function () {
        if (submittedRef.current) return
        submittedRef.current = true
        var intent = String(latestRef.current || '')
        var sid = String(sessionId)
        // 按下发送键即交还控制权：标记已释放（挡住旧轮询竞态）、清空草稿、撤下 pending interaction。
        // 不等压缩完成——后台请求继续跑，提示条留在「正在按你的保留意图压缩…」的忙碌态。
        releaseGuide(sid)
        if (inputActions && typeof inputActions.setDraft === 'function') inputActions.setDraft('')
        else setLocalDraft('')
        dropGuideInteraction(sid)
        try {
          fetch('/refuse-compaction/guide/commit?sessionId=' + encodeURIComponent(sid), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ intent: intent }),
          }).then(function (res) {
            if (!res || res.ok) return
            // 服务端明确失败（非 2xx）：尝试结束引导态，让提示条回到可重新操作的原样。
            try { fetch('/refuse-compaction/guide/cancel?sessionId=' + encodeURIComponent(sid), { method: 'POST' }) } catch (error) { /* 忽略 */ }
          }).catch(function () {
            // 请求可能没送达：清掉可能仍开着的引导态（没收到 commit 就不会执行压缩）。
            try { fetch('/refuse-compaction/guide/cancel?sessionId=' + encodeURIComponent(sid), { method: 'POST' }) } catch (error) { /* 忽略 */ }
          })
        } catch (error) { /* 装饰性功能，失败静默 */ }
      }
      var cancel = function () {
        var sid = String(sessionId)
        try {
          // 与提示条取消同款：先标记本地已释放（挡住旧轮询竞态）、清草稿、
          // 撤下接管；宿主确认失败时恢复 released 标记，让轮询重新接管。
          releaseGuide(sid)
          if (inputActions && typeof inputActions.setDraft === 'function') inputActions.setDraft('')
          else setLocalDraft('')
          dropGuideInteraction(sid)
          fetch('/refuse-compaction/guide/cancel?sessionId=' + encodeURIComponent(sid), { method: 'POST' })
            .then(function (res) { return res.ok ? res.json() : null })
            .then(function (data) {
              if (!data || data.ok !== true) delete guideRuntime.released[sid]
            })
            .catch(function () {
              delete guideRuntime.released[sid]
            })
        } catch (error) {
          delete guideRuntime.released[sid]
        }
      }
      var onKeyDown = function (event) {
        if (!event || event.key !== 'Enter') return
        if (event.shiftKey) return
        if (event.ctrlKey || event.altKey || event.metaKey) return
        if (event.nativeEvent && event.nativeEvent.isComposing) return
        if (composingRef.current) return
        if (event.keyCode === 229) return
        if (typeof event.preventDefault === 'function') event.preventDefault()
        submit()
      }
      var children = [
        h('textarea', {
          key: 'input',
          ref: taRef,
          value: text,
          rows: 2,
          'aria-label': t('guidePlaceholder'),
          placeholder: t('guidePlaceholder'),
          style: guideTextareaStyle,
          onChange: function (event) { updateText(event.currentTarget ? event.currentTarget.value : event.target.value) },
          onKeyDown: onKeyDown,
          onCompositionStart: function () { composingRef.current = true },
          onCompositionEnd: function () { composingRef.current = false },
        }),
        h('div', { key: 'footer', style: guideFooterStyle },
          h('div', { key: 'hint', style: guideErrorStyle }, ''),
          h('button', {
            key: 'cancel',
            type: 'button',
            style: guideCancelStyle,
            onClick: cancel,
          }, t('barCancelBtn')),
          h('button', {
            key: 'send',
            type: 'button',
            style: guideSendStyle,
            onClick: submit,
          }, t('guideSend')),
        ),
      ]
      return h('div', { className: 'refuse-compaction-guide-composer', style: guideCardStyle }, children)
    }

    var gaugeBaseStyle = {
      margin: '2px 0',
      padding: '6px 12px',
      fontSize: '12px',
      lineHeight: 1.6,
      display: 'flex',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: '10px',
      borderRadius: '6px',
      border: '1px solid rgba(110,150,235,0.4)',
      background: 'rgba(110,150,235,0.07)',
    }
    var tierBtnStyle = {
      padding: '2px 10px',
      fontSize: '12px',
      cursor: 'pointer',
      borderRadius: '999px',
      border: '1px solid rgba(128,128,128,0.4)',
      background: 'transparent',
      color: 'inherit',
      fontWeight: 600,
    }
    var RING_RADIUS = 11
    var RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

    /** token 数缩写（纯函数，测试直用）：1234 → 1.2k，262144 → 262k。 */
    function formatTokens(n) {
      if (!Number.isFinite(n)) return '—'
      if (n < 1000) return String(Math.round(n))
      return (n / 1000).toFixed(n < 10000 ? 1 : 0) + 'k'
    }

    /** 仪表可见性（纯函数，测试直用）：占用距压缩点不足 revealAhead → true。 */
    function gaugeVisible(data, revealAhead) {
      if (!data || typeof data !== 'object') return false
      var occ = data.occupancy
      var eff = data.effectiveRatio
      var tokens = data.occupancyTokens
      var point = data.compactionPoint
      if (typeof occ !== 'number' || !Number.isFinite(occ)) return false
      if (typeof eff !== 'number' || !Number.isFinite(eff) || eff <= 0) return false
      if (typeof tokens !== 'number' || typeof point !== 'number' || point <= 0) return false
      var ahead = Number.isFinite(revealAhead) ? Math.min(Math.max(revealAhead, 0), 1) : 0.2
      return occ >= eff * (1 - ahead)
    }

    /**
     * 仪表主文本（纯函数，测试直用）：X% = 当前上下文 / 压缩点（越过钳 100%），
     * 括号内同口径"已用 / 压缩点"——与环形进度一致。总窗口占比交给 dsh 自带的
     * ContextMeter，不重复强调（0.2.9：原"已用 / 窗口"口径误导，压缩点由本插件
     * 按当前压缩引擎的生效配置现算）。
     */
    function gaugeText(data, t) {
      var used = data && typeof data.occupancyTokens === 'number' && Number.isFinite(data.occupancyTokens)
        ? data.occupancyTokens : 0
      var point = data && typeof data.compactionPoint === 'number' && Number.isFinite(data.compactionPoint) && data.compactionPoint > 0
        ? data.compactionPoint : 0
      var pct = point > 0 ? Math.min(100, Math.round((used / point) * 100)) : 0
      return pct + '%（' + formatTokens(used) + ' / ' + formatTokens(point) + ' ' + t('gaugePoint') + '）'
    }

    /** F3 动画样式（页面侧一次性注入；测试环境无 document 时跳过）。 */
    function ensureGaugeStyle() {
      if (typeof document === 'undefined' || !document.head) return
      if (document.getElementById('refuse-compaction-style')) return
      var style = document.createElement('style')
      style.id = 'refuse-compaction-style'
      style.textContent = ''
        + '.refuse-compaction-prompt-bar, .refuse-compaction-gauge { animation: refuseBarIn 0.3s ease-out; }'
        + '@keyframes refuseBarIn { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: none; } }'
        + '.refuse-compaction-prompt-bar.ask { animation: refuseBarIn 0.3s ease-out, refuseAskPulse 1.8s ease-in-out 0.3s infinite; }'
        + '@keyframes refuseAskPulse {'
        + '  0%, 100% { border-color: rgba(255,140,90,0.45); box-shadow: none; }'
        + '  50% { border-color: rgba(255,140,90,0.95); box-shadow: 0 0 0 3px rgba(255,140,90,0.14); }'
        + '}'
        + '.refuse-compaction-gauge circle.fg { transition: stroke-dashoffset 0.6s ease, stroke 0.6s ease; }'
        + '.refuse-compaction-gauge.near { animation: refuseBarIn 0.3s ease-out, refuseNearPulse 1.8s ease-in-out 0.3s infinite; }'
        + '@keyframes refuseNearPulse {'
        + '  0%, 100% { border-color: rgba(110,150,235,0.4); box-shadow: none; }'
        + '  50% { border-color: rgba(255,150,80,0.9); box-shadow: 0 0 0 3px rgba(255,150,80,0.13); }'
        + '}'
        + '.refuse-compaction-gauge button { transition: background 0.25s ease, color 0.25s ease, border-color 0.25s ease; }'
      document.head.appendChild(style)
    }

    /**
     * F1 占用仪表：按 (sessionId, turn) 轮询宿主压力快照；只在"活尾回合"
     * （data.currentTurn === turn）持续轮询与展示，老回合尾巴单次探查后静默。
     * 距压缩点不足 revealAhead（设置项，默认 0.2）才渲染：环形进度（F3 过渡）
     * + "百分比（token 数）+ 距压缩点" + 四档快切（写设置表单，全局档生效）。
     */
    function RefuseGauge(props) {
      var t = props && typeof props.t === 'function' ? props.t : function (key) { return key }
      var sessionId = ownerSession(props)
      var form = props && props.form
      var turn = ownerTurn(props)
      var stateRef = React.useState(undefined)
      var state = stateRef[0]
      var setState = stateRef[1]
      var pollRef = React.useRef(null)
      /** 档位乐观更新的保护窗：{ value, at }——写入链落地前轮询带回的旧档位不覆盖高亮。 */
      var pendingTierRef = React.useRef(null)
      React.useEffect(function () {
        if (sessionId === undefined || turn === undefined) return undefined
        var disposed = false
        var timer
        var poll = function () {
          try {
            var url = '/refuse-compaction/state.json?sessionId=' + encodeURIComponent(String(sessionId)) + '&turn=' + encodeURIComponent(String(turn))
            fetch(url)
              .then(function (res) { return res.ok ? res.json() : null })
              .then(function (data) {
                if (disposed || !data || typeof data !== 'object') return
                // 仪表轮询搭车同步引导态：活尾回合的仪表持续轮询（3s），且这是
                // 唯一不受功能开关/占用率/可见性影响的轮询器——host 侧 /compact-sp
                // 命令置的引导态 ≤3s 内被客户端看到并接管输入框。放在 currentTurn
                // 检查之前：老尾巴的单次探查也会调一次——幂等，无害。
                applyGuideFromState(data, sessionId)
                // turnTail 在回合结束后才渲染，此刻宿主 currentTurn 已推进到
                // turn+1（turn-stopping 写 turn+1）——"活尾回合" = 本条目回合号
                // 恰是最近完成的回合。失配 = 老尾巴：停轮询并隐藏（仪表随最新
                // 回合尾"移动"）。
                if (data.currentTurn !== turn + 1) {
                  if (timer !== undefined) {
                    clearInterval(timer)
                    timer = undefined
                  }
                  setState(function (current) { return current === undefined ? current : undefined })
                  return
                }
                // 乐观保护窗：点击档位后 2.5s 内，轮询若带回旧档位（写入链
                // form→loader→volatile 与 clear-override 尚未落地）以点击值为准
                // （生效档 tier 与全局档 globalTier 一起保护）；确认或超时即解除。
                var pending = pendingTierRef.current
                if (pending !== null) {
                  if (data.tier === pending.value && data.globalTier === pending.value) pendingTierRef.current = null
                  else if (Date.now() - pending.at > 2500) pendingTierRef.current = null
                  else data = Object.assign({}, data, { tier: pending.value, globalTier: pending.value })
                }
                setState(data)
                if (timer === undefined) timer = setInterval(poll, 3000)
              })
              .catch(function () {
                // 装饰性功能，失败静默
              })
          } catch (error) {
            // 装饰性功能，失败静默
          }
        }
        pollRef.current = poll
        poll()
        return function () {
          disposed = true
          pollRef.current = null
          if (timer !== undefined) clearInterval(timer)
        }
      }, [sessionId, turn])
      if (state === undefined) return null
      var snap = form && typeof form.getSnapshot === 'function' ? form.getSnapshot() : undefined
      var snapValue = snap && typeof snap.value === 'object' && snap.value !== undefined ? snap.value : {}
      // 0.6.4：优先用 state.json 的会话生效 revealAhead（命名配置覆盖），旧宿主缺该键时回落表单快照（全局）。
      var revealAheadSource = state.revealAhead !== undefined && state.revealAhead !== null ? state.revealAhead : snapValue.revealAhead
      var revealAhead = Number(revealAheadSource)
      if (!gaugeVisible(state, revealAhead)) return null
      var progress = Math.min(Math.max(state.occupancyTokens / state.compactionPoint, 0), 1)
      var near = progress >= 0.85
      // 距压缩点（用户要求保留原样，直观）：越过压缩点后钳 0
      var remaining = Math.max(0, state.compactionPoint - state.occupancyTokens)
      var writable = snap && snap.writable === true
      // 高亮**会话生效档**（payload.tier = peekTier）：quiet 按钮写的会话覆盖
      // （临时/禁止）立即反映在仪表上，与询问条口径一致；覆盖生效时按钮加虚线
      // 边框 + 悬停说明，点击任意档位 = 写全局档 + 清覆盖。
      var activeTier = String(state.tier ?? state.globalTier ?? 'off')
      var overridden = state.tier !== undefined && state.globalTier !== undefined && state.tier !== state.globalTier
      var tiers = [
        { value: 'off', label: t('tierShortOff') },
        { value: 'temporary', label: t('tierShortTemporary') },
        { value: 'manual', label: t('tierShortManual') },
        { value: 'forbid', label: t('tierShortForbid') },
      ]
      var ringChildren = [
        h('circle', { key: 'bg', cx: 14, cy: 14, r: RING_RADIUS, fill: 'none', stroke: 'rgba(128,128,128,0.25)', strokeWidth: 3 }),
        h('circle', {
          key: 'fg',
          className: 'fg',
          cx: 14,
          cy: 14,
          r: RING_RADIUS,
          fill: 'none',
          stroke: near ? 'rgba(255,150,80,0.9)' : 'rgba(110,150,235,0.9)',
          strokeWidth: 3,
          strokeLinecap: 'round',
          strokeDasharray: RING_CIRCUMFERENCE,
          strokeDashoffset: RING_CIRCUMFERENCE * (1 - progress),
          transform: 'rotate(-90 14 14)',
        }),
      ]
      var children = [
        h('svg', {
          key: 'ring',
          width: 28,
          height: 28,
          viewBox: '0 0 28 28',
          'aria-hidden': 'true',
          style: { flexShrink: 0 },
        }, ringChildren),
        h('div', {
          key: 'text',
          style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
        }, [
          h('div', { key: 'main' }, gaugeText(state, t)),
          h('div', { key: 'sub', style: { opacity: 0.7 } }, t('gaugeToCompaction') + ' ' + formatTokens(remaining) + ' tokens'),
        ]),
        h('div', {
          key: 'tiers',
          style: { display: 'flex', gap: '6px', alignItems: 'center', marginLeft: 'auto' },
        }, [h('span', { key: 'label', style: { opacity: 0.7 } }, t('gaugeTierPrompt'))].concat(tiers.map(function (tier) {
          var active = tier.value === activeTier
          return h('button', {
            key: tier.value,
            type: 'button',
            disabled: writable !== true,
            title: active && overridden ? t('gaugeSessionOverride') : undefined,
            style: Object.assign({}, tierBtnStyle, active ? {
              background: 'rgba(110,150,235,0.22)',
              borderColor: 'rgba(110,150,235,0.65)',
            } : {}, active && overridden ? { borderStyle: 'dashed' } : {}),
            onClick: function () {
              try {
                if (writable && tier.value !== activeTier && form && typeof form.set === 'function') {
                  void form.set('tier', tier.value)
                  // 会话覆盖生效中：点击档位还要清掉本会话覆盖，否则覆盖继续压着
                  // 生效档，点击"看不出效果"（全局档没变时 syncGlobalTier 不清覆盖）
                  if (overridden) {
                    void fetch('/refuse-compaction/clear-override?sessionId=' + encodeURIComponent(String(sessionId)), { method: 'POST' }).catch(function () {})
                  }
                  // 乐观更新 + 保护窗：立即翻按钮高亮（生效档与全局档一起翻）；
                  // 不要立即重轮询——写入链落地前轮询带回的旧档位会把高亮打回去
                  //（0.2.4 卡手根因）
                  pendingTierRef.current = { value: tier.value, at: Date.now() }
                  setState(function (current) {
                    return current ? Object.assign({}, current, { tier: tier.value, globalTier: tier.value }) : current
                  })
                }
              } catch (error) {
                // 装饰性功能，失败静默
              }
            },
          }, tier.label)
        }))),
      ]
      // 输出预算守门（A）：宿主判定「下次请求会压低 maxTokens」时提前告知。
      // 仪表阈值（compactionPoint × (1 − revealAhead)，默认 22,938）早于守门
      // 触发点（越过压缩点 28,672），所以这句提醒不会晚于仪表出现。
      var guard = state.outputGuard
      if (guard && guard.armed === true && Number.isFinite(guard.configured) && Number.isFinite(guard.effective)) {
        children.push(h('div', {
          key: 'guard',
          style: { flexBasis: '100%', marginTop: '2px', color: 'rgba(190,90,50,0.95)', fontSize: '11px' },
        }, t('gaugeOutputGuard') + ' · ' + formatTokens(guard.configured) + ' → ' + formatTokens(guard.effective)))
      }
      return h('div', {
        className: 'refuse-compaction-gauge' + (near ? ' near' : ''),
        style: gaugeBaseStyle,
      }, children)
    }

    function Section(props) {
      var form = props && props.form
      var t = props && props.t ? props.t : function (key) { return key }

      // Re-render when the language changes; registration bumps the locale
      // revision and `t` reads the active locale at call time.
      var localeFace = props && props.localeFace
      var bump = React.useState(0)
      var setBump = bump[1]
      React.useEffect(
        function () {
          if (!localeFace || typeof localeFace.subscribe !== 'function') return undefined
          return localeFace.subscribe(function () {
            setBump(function (n) { return n + 1 })
          })
        },
        [localeFace],
      )

      var state = React.useState(function () {
        return form ? form.getSnapshot() : undefined
      })
      var snapshot = state[0]
      var setSnapshot = state[1]
      React.useEffect(
        function () {
          if (!form) return undefined
          setSnapshot(form.getSnapshot())
          return form.subscribe(function () {
            setSnapshot(form.getSnapshot())
          })
        },
        [form],
      )

      // 0.6.4 分页（Q-G：纯客户端 state）与「当前修改的配置」（Q-E）。两页共用同一份 form
      // 快照（form.subscribe 驱动重渲染），任一页写入后另一页自然同步。
      // 这些 hook 必须在任何提前 return 之前调用，保持 hooks 顺序稳定。
      var tabState = React.useState('quick')
      var tab = tabState[0]
      var setTab = tabState[1]
      var targetState = React.useState('')
      var target = targetState[0]
      var setTarget = targetState[1]

      if (!form || !snapshot) return h('div', { style: hintStyle }, t('noService'))
      if (snapshot.status === 'loading') return h('div', { style: hintStyle }, t('loading'))
      if (snapshot.status === 'unavailable' || snapshot.value === undefined) {
        return h('div', { style: hintStyle }, t('unavailable'))
      }

      var value = snapshot.value
      var user = snapshot.user && typeof snapshot.user === 'object' ? snapshot.user : {}
      var writable = snapshot.writable === true
      var entries = normalizeProfileEntries(value.profiles)
      var overridden = function (fieldId) {
        return Object.prototype.hasOwnProperty.call(user, fieldId)
      }
      var field = function (id, extra) {
        return Object.assign(
          {
            resetLabel: t('reset'),
            resetTitle: t('resetTitle'),
            disabled: !writable,
            overridden: overridden(id),
            onCommit: function (next) {
              if (!writable) return
              void form.set(id, next)
            },
            onReset: function () {
              if (!writable) return
              void form.unset(id)
            },
          },
          extra,
        )
      }
      var writeProfiles = function (next) {
        if (!writable) return
        void form.set('profiles', next)
      }

      var tabRow = h(
        'div',
        { style: tabRowStyle, role: 'group' },
        h('button', {
          type: 'button',
          'aria-pressed': tab !== 'custom',
          onClick: function () { setTab('quick') },
          style: tabButtonStyle(tab !== 'custom'),
        }, t('tabQuick')),
        h('button', {
          type: 'button',
          'aria-pressed': tab === 'custom',
          onClick: function () { setTab('custom') },
          style: tabButtonStyle(tab === 'custom'),
        }, t('tabCustom')),
      )

      if (tab !== 'custom') {
        // 快速配置页（精简）：subagentExempt（全局、不在折叠卡片内、Q-D）+ 提醒句 + 多配置编辑器。
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          tabRow,
          h(Field, field('subagentExempt', {
            label: t('subagentExemptLabel'),
            description: t('subagentExemptDesc'),
            type: 'switch',
            onLabel: t('outputGuardAuto'),
            offLabel: t('outputGuardOff'),
            value: value.subagentExempt !== false,
          })),
          h('div', { style: hintStyle }, t('quickReminder')),
          h(ProfilesEditor, {
            t: t,
            value: value.profiles,
            writable: writable,
            onChange: writeProfiles,
          }),
          writable ? null : h('div', { style: hintStyle }, t('readOnly')),
        )
      }

      // 自定义配置页（详细）：顶部不折叠「当前修改的配置」+ 九组 DrawerGroup。
      var nameList = []
      for (var ni = 0; ni < entries.length; ni++) {
        var rawName = entries[ni] && typeof entries[ni].name === 'string' ? entries[ni].name.trim() : ''
        if (rawName !== '' && nameList.indexOf(rawName) < 0) nameList.push(rawName)
      }
      var selectedName = nameList.indexOf(target) >= 0 ? target : ''
      var selectedEntry = null
      if (selectedName !== '') {
        for (var ei = 0; ei < entries.length; ei++) {
          if (entries[ei] && typeof entries[ei].name === 'string' && entries[ei].name.trim() === selectedName) {
            selectedEntry = entries[ei]
            break
          }
        }
      }
      var overrideTarget = selectedEntry !== null
      var selectedKey = overrideTarget ? 'profile:' + selectedName : 'global'
      var effective = function (key) {
        return settingEffectiveValue(value, selectedEntry, SETTING_BY_KEY[key])
      }
      var setProfileOverride = function (key, present, next) {
        if (!writable || !overrideTarget) return
        var index = entries.indexOf(selectedEntry)
        if (index < 0) return
        var updated = Object.assign({}, selectedEntry)
        if (present) updated[key] = next
        else delete updated[key]
        writeProfiles(entries.map(function (entry, i) { return i === index ? updated : entry }))
      }
      var settingField = function (def) {
        if (!def) return null
        var effValue = settingEffectiveValue(value, selectedEntry, def)
        var isOverridden = overrideTarget ? hasSettingOverride(selectedEntry, def.key) : overridden(def.key)
        return h(Field, {
          key: def.key + ':' + selectedKey,
          label: t(def.labelKey),
          description: t(def.descKey),
          type: def.kind === 'switch' ? 'switch' : (def.kind === 'select' ? 'select' : def.kind),
          value: effValue,
          options: def.options ? def.options.map(function (opt) { return { value: opt.value, label: t(opt.labelKey) } }) : undefined,
          min: def.min,
          max: def.max,
          step: def.step,
          onLabel: t('outputGuardAuto'),
          offLabel: t('outputGuardOff'),
          disabled: !writable,
          overridden: isOverridden,
          resetLabel: overrideTarget ? t('resetToGlobal') : t('reset'),
          resetTitle: overrideTarget ? t('resetToGlobalTitle') : t('resetTitle'),
          onCommit: function (next) {
            if (!writable) return
            if (overrideTarget) {
              setProfileOverride(def.key, true, next)
              return
            }
            void form.set(def.key, next)
          },
          onReset: function () {
            if (!writable) return
            if (overrideTarget) {
              setProfileOverride(def.key, false)
              return
            }
            void form.unset(def.key)
          },
        })
      }

      var onOff = function (flag) { return t(flag ? 'outputGuardAuto' : 'outputGuardOff') }
      var tierShortKeyOf = function (mode) {
        if (mode === 'temporary') return 'tierShortTemporary'
        if (mode === 'manual') return 'tierShortManual'
        if (mode === 'forbid') return 'tierShortForbid'
        return 'tierShortOff'
      }
      var resumeLabelOf = function (mode) {
        if (mode === 'continue') return t('autoResumeContinue')
        if (mode === 'recover') return t('autoResumeRecover')
        return t('autoResumeOff')
      }
      var effGuided = effective('guidedCompaction') === true
      var effAutoResume = effective('autoResume')
      var effContext = effective('contextAware') === true
      var effDefense = effective('finalDefense') === true
      var effKeepRounds = effective('guidedKeepRounds')

      var tierChildren = [
        h('div', { key: 'intro', style: hintStyle }, t('intro1'), h('br'), h('br'), t('intro2')),
        settingField(SETTING_BY_KEY.tier),
        settingField(SETTING_BY_KEY.promptBar),
      ]
      var overflowChildren = [
        settingField(SETTING_BY_KEY.spareOverflow),
        settingField(SETTING_BY_KEY.overflowTakeover),
      ]
      var injectionChildren = [settingField(SETTING_BY_KEY.guidedCompaction)]
      if (effGuided) {
        injectionChildren.push(settingField(SETTING_BY_KEY.guidedKeepRounds))
        injectionChildren.push(settingField(SETTING_BY_KEY.subagentCompactTool))
        injectionChildren.push(settingField(SETTING_BY_KEY.selfCompactNeverAutoApprove))
        injectionChildren.push(settingField(SETTING_BY_KEY.selfCompactTool))
      }
      var resumeChildren = [settingField(SETTING_BY_KEY.autoResume)]
      if (effAutoResume !== 'off') resumeChildren.push(settingField(SETTING_BY_KEY.autoResumeMax))
      if (effAutoResume === 'recover') resumeChildren.push(settingField(SETTING_BY_KEY.autoResumeMinTail))
      // warmupIdleMs / warmupAwaitMaxMs 在⑤无感预热组常显（不随 warmup 开关隐藏）。
      var warmupChildren = [
        settingField(SETTING_BY_KEY.warmup),
        settingField(SETTING_BY_KEY.warmupIdleMs),
        settingField(SETTING_BY_KEY.warmupAwaitMaxMs),
      ]
      var contextChildren = [settingField(SETTING_BY_KEY.contextAware)]
      if (effContext) {
        contextChildren.push(settingField(SETTING_BY_KEY.contextAwareTool))
        contextChildren.push(settingField(SETTING_BY_KEY.contextAwareNote))
      }
      var defenseChildren = [settingField(SETTING_BY_KEY.finalDefense)]
      if (effDefense) {
        defenseChildren.push(settingField(SETTING_BY_KEY.finalDefensePercent))
        defenseChildren.push(settingField(SETTING_BY_KEY.finalDefenseTokens))
        defenseChildren.push(settingField(SETTING_BY_KEY.finalDefenseNote))
      }
      var guardChildren = [settingField(SETTING_BY_KEY.outputGuard)]
      var miscChildren = [settingField(SETTING_BY_KEY.revealAhead)]

      var groupDefs = [
        {
          id: 'tier',
          title: t('groupTierTitle'),
          summary: t(tierShortKeyOf(effective('tier'))) + ' · ' + t('promptBarLabel') + ' ' + onOff(effective('promptBar')),
          children: tierChildren,
        },
        {
          id: 'overflow',
          title: t('groupOverflowTitle'),
          summary: t('overflowTakeoverLabel') + ' ' + onOff(effective('overflowTakeover')) + ' · ' + t('spareOverflowLabel') + ' ' + onOff(effective('spareOverflow')),
          children: overflowChildren,
        },
        {
          id: 'injection',
          title: t('groupInjectionTitle'),
          summary: onOff(effGuided) + (effGuided ? ' · ' + t('guidedKeepRoundsLabel') + ' ' + String(effKeepRounds) : ''),
          children: injectionChildren,
        },
        {
          id: 'autoResume',
          title: t('groupAutoResumeTitle'),
          summary: resumeLabelOf(effAutoResume),
          children: resumeChildren,
        },
        {
          id: 'warmup',
          title: t('groupWarmupTitle'),
          summary: onOff(effective('warmup')),
          children: warmupChildren,
        },
        {
          id: 'contextAware',
          title: t('groupContextTitle'),
          summary: onOff(effContext),
          children: contextChildren,
        },
        {
          id: 'finalDefense',
          title: t('groupFinalDefenseTitle'),
          summary: onOff(effDefense),
          children: defenseChildren,
        },
        {
          id: 'outputGuard',
          title: t('groupOutputGuardTitle'),
          summary: effective('outputGuard') === 'off' ? t('outputGuardOff') : t('outputGuardAuto'),
          children: guardChildren,
        },
        {
          id: 'misc',
          title: t('groupMiscTitle'),
          summary: t('revealAheadLabel') + ' ' + String(effective('revealAhead')),
          children: miscChildren,
        },
      ]
      var groupNodes = groupDefs.map(function (group) {
        return h(DrawerGroup, {
          key: group.id,
          id: 'refuse-compaction-group-' + group.id,
          t: t,
          title: group.title,
          summary: group.summary,
          children: group.children,
        })
      })

      var targetOptions = [{ value: '', label: t('globalConfigLabel') }]
      for (var ti = 0; ti < nameList.length; ti++) {
        targetOptions.push({ value: nameList[ti], label: nameList[ti] })
      }
      var targetBlock = h(
        'div',
        { key: 'target', style: configTargetStyle },
        h('div', { style: labelStyle }, t('currentConfigLabel')),
        h('div', { style: hintStyle }, t('currentConfigDesc')),
        h(
          'select',
          {
            'aria-label': t('currentConfigLabel'),
            value: selectedName,
            style: inputStyle,
            onChange: function (event) {
              setTarget(event.currentTarget.value)
            },
          },
          targetOptions.map(function (opt, optIndex) {
            return h('option', { key: 'target-' + optIndex + '-' + opt.value, value: opt.value }, opt.label)
          }),
        ),
      )

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        tabRow,
        targetBlock,
        groupNodes,
        writable ? null : h('div', { style: hintStyle }, t('readOnly')),
      )
    }

    function apply(ctx) {
      var locale = ctx.locale
      var t = locale && typeof locale.bind === 'function' ? locale.bind(NS) : function (key) { return key }

      // F1 仪表需要设置表单（revealAhead 读取 + 档位快切写入）；宿主未挂载时
      // 表单快照 status=unavailable，仪表自然不渲染。提前捕获供槽位闭包使用。
      var gaugeForm = null
      try {
        if (ctx.configForms && typeof ctx.configForms.get === 'function') gaugeForm = ctx.configForms.get(NS)
      } catch (error) {
        gaugeForm = null
      }

      // 可引导压缩运行时：重置待交互表（插件重载时旧 interaction 随旧 fiber 销毁）。
      // 0.4.14/0.4.15：优先直接读模块 inject 声明的 ctx.uiSession（官方 client 插件同款，
      // 例如 client-ui-approval 的 inject 就包含 uiSession）；旧写法只在 ctx.inject 回调里
      // 注册，部分宿主/刷新缓存下回调未落到导致 guideRuntime.publisher 为 null，composer 槽
      // 从未注册 → 引导态不接管输入框、也没有取消按钮。保留 ctx.inject 兜底以兼容只暴露
      // 该方法的宿主；两条路径只注册一次（guideRuntime 守卫）。
      guideRuntime.publisher = null
      guideRuntime.interactions = {}
      guideRuntime.released = {}
      var attachGuideRuntime = function (uiSession, effectOwner) {
        if (!uiSession || typeof uiSession.registerPendingInteraction !== 'function') return
        if (typeof guideRuntime.publisher === 'function') return
        try {
          guideRuntime.publisher = uiSession.registerPendingInteraction(function () { return 0 })
          try {
            var owner = effectOwner || ctx
            owner.effect(function () {
              return function () {
                guideRuntime.publisher = null
                guideRuntime.interactions = {}
                guideRuntime.released = {}
              }
            }, 'refuse-compaction: guided composer runtime')
          } catch (error) { /* effect 包装失败不拖垮接管 */ }
          // 常注册、选择器只认本插件的 pending interaction（纯函数）。
          ctx.slots.inject('conversation.composer', function () {
            return ctx.slots.register({
              name: 'conversation.composer',
              priority: -100,
              locale: NS,
              select: function (owner) {
                var pending = owner && owner.pendingInteraction
                return pending && pending.kind === GUIDE_INTERACTION_KIND ? pending : null
              },
            }, GuidedComposer)
          })
        } catch (error) {
          guideRuntime.publisher = null
        }
      }
      try {
        if (ctx.uiSession && typeof ctx.uiSession.registerPendingInteraction === 'function') {
          attachGuideRuntime(ctx.uiSession, ctx)
        } else if (typeof ctx.inject === 'function') {
          ctx.inject(['uiSession'], function (scope) {
            try { attachGuideRuntime(scope && scope.uiSession, scope) } catch (error) { guideRuntime.publisher = null }
          })
        }
      } catch (error) {
        guideRuntime.publisher = null
      }

      // 对话内提示条 + F1 占用仪表：向 conversation.chat.turnTail 列表槽注册两条
      // 扩展项（每条 entry 收到 owner {turn, seq, openFile} + session 作用域注入
      // 的 sessionId）。按 (sessionId, turn) 轮询宿主状态查询，无内容返回 null。
      try {
        ensureGaugeStyle()
      } catch (error) {
        // 样式注入失败不影响条目注册（无动画也要能显示）
      }
      // 两条注册各自 try/catch：一条失败不许拖垮另一条（此前共用一个 catch，
      // 任一条抛错就等于两条全丢，且静默无痕）。
      try {
        ctx.slots.inject('conversation.chat.turnTail', function () {
          return ctx.slots.register({
            name: 'conversation.chat.turnTail',
            id: 'refuse-compaction-prompt',
            locale: NS,
            inject: function (sessionId) { return { sessionId: sessionId } },
          }, RefusePromptBar)
        })
      } catch (error) {
        // 装饰性功能，单条失败静默（不许拖垮另一条）
      }
      try {
        ctx.slots.inject('conversation.chat.turnTail', function () {
          return ctx.slots.register({
            name: 'conversation.chat.turnTail',
            id: 'refuse-compaction-gauge',
            locale: NS,
            inject: function (sessionId) { return { sessionId: sessionId, form: gaugeForm } },
          }, RefuseGauge)
        })
      } catch (error) {
        // 装饰性功能，单条失败静默（不许拖垮另一条）
      }

      // Register one locale at a time: the multi-locale form requires every
      // built-in locale to be present, while the single-locale form is the
      // documented path for namespaces outside DSH's merged table. A locale the
      // runtime does not know is skipped rather than fatal — English still shows.
      if (locale && typeof locale.register === 'function') {
        ctx.effect(
          function () {
            var disposers = []
            for (var id of ['en', 'zh']) {
              try {
                disposers.push(locale.register(NS, id, MESSAGES[id]))
              } catch (error) {
                // keep the remaining locales; the fallback chain covers the gap
              }
            }
            return function () {
              for (var dispose of disposers) {
                try {
                  dispose()
                } catch (error) {
                  // disposers are idempotent; ignore
                }
              }
            }
          },
          'refuse-compaction: dictionaries',
        )
      }

      var forms = ctx.configForms
      if (!forms || typeof forms.get !== 'function') return
      var form = forms.get(NS)
      var register = function () {
        return ctx.slots.inject('settings.section', function () {
          return ctx.slots.register(
            {
              name: 'settings.section',
              id: NS,
              order: 57,
              label: function () {
                return t('sectionLabel')
              },
              locale: NS,
              inject: function () {
                return { form: form, t: t, localeFace: locale }
              },
            },
            Section,
          )
        })
      }
      if (typeof forms.whileServed !== 'function') {
        ctx.effect(register, 'refuse-compaction: settings section')
        return
      }
      ctx.effect(
        function () {
          return forms.whileServed([NS], register)
        },
        'refuse-compaction: settings section',
      )
    }

    exports.apply = apply
    exports.inject = inject
    exports.MESSAGES = MESSAGES
    exports.barText = barText
    exports.whyLabel = whyLabel
    exports.gaugeVisible = gaugeVisible
    exports.gaugeText = gaugeText
    exports.formatTokens = formatTokens
    exports.normalizeNumberInput = normalizeNumberInput
    exports.normalizeProfileEntries = normalizeProfileEntries
    exports.profileModelTokens = profileModelTokens
    exports.duplicateProfileTokens = duplicateProfileTokens
    exports.formatProfileConflicts = formatProfileConflicts
    exports.profileOverrideSelectValue = profileOverrideSelectValue
    exports.profileOverrideOptions = profileOverrideOptions
    exports.applyProfileOverride = applyProfileOverride
    exports.nextProfileName = nextProfileName
    exports.PROFILE_OVERRIDE_FIELDS = PROFILE_OVERRIDE_FIELDS
    exports.PROFILE_LIMIT = PROFILE_LIMIT
    exports.DrawerGroup = DrawerGroup
    exports.SETTING_FIELDS = SETTING_FIELDS
    exports.SETTING_KEYS = SETTING_FIELDS.map(function (def) { return def.key })
    exports.hasSettingOverride = hasSettingOverride
    exports.settingEffectiveValue = settingEffectiveValue
    exports.RefusePromptBar = RefusePromptBar
    exports.RefuseGauge = RefuseGauge
    exports.GuidedComposer = GuidedComposer
    exports.GUIDE_INTERACTION_KIND = GUIDE_INTERACTION_KIND
    exports.ensureGuideInteraction = ensureGuideInteraction
    exports.dropGuideInteraction = dropGuideInteraction
    exports.releaseGuide = releaseGuide
    exports.applyGuideFromState = applyGuideFromState
    exports.guideRuntime = guideRuntime
    return module.exports
  },
})
