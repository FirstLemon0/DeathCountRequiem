// ==========================================================================
// buddyfight モジュール 22 — CPU対戦（ローカルAI）: 機構＋頭脳
// 設計の正: docs/CPU対戦_設計メモ_2026-07-02.md（grill Q1〜Q13 合意済み）。
// - 機構: 駆動（ターン駆動 aiTurnStep / 対抗ミニループ aiPendingStep / 応答窓 aiWindowStep=Q11）と
//   seam 応答（aiAnswerSelection / aiAnswerConfirm。src/16 chooseCardEntries・src/11 confirmChoiceAsync から呼ばれる）。
//   CPUの答えは必ず min/max/allowCancel を守り、判断に失敗したら「合法だが凡庸」へフォールバックする（Q9）。
// - 頭脳: cardValue / scoreAction系 / aiChooseSelection / aiDecideConfirm の純関数群（後から差し替え可能）。
// - OFF時の不変性: aiSession.seats が全 false なら全フックが素通り。ネット対戦・権威サーバ・thin では無効。
// ==========================================================================

const aiSession = {
  seats: [false, false], // 席ごとのCPUフラグ（UIは P2=1 を true にする。CPU vs CPU テストは両方 true）
  waitMs: 500, // 1手ごとの見せウェイト（Q8）。0 なら render 駆動を止め、テストが pump を明示駆動する
  running: false, // aiPump の再入ガード
  scheduled: false,
  actionCount: 0, // 1ターンの行動数（Q9 暴走ガード）
  actionCap: 100,
  turnKey: "", // ターン切替検出（actionCount / failedActionKeys 等のリセット）
  failedActionKeys: new Set(), // 実行しても状態が変わらなかった行動（同一ターン内は再試行しない）
  declarationProbes: [], // 宣言(pendingAction)を伴う行動の不発検出待ち { key, before, pending, turnKey }（aiSettleDeclarationProbes）
  usedOnceKeys: new Set(), // このターンに使った場/ドロップ起動能力（同一能力の連打防止）
  handledWindows: new WeakSet(), // 判断済みの応答窓イベント（同じ窓を再判断しない）
  waitingPendings: new WeakSet(), // CPU応答側だが「宣言側(人間)の攻撃側対抗」を待っている pending
  stalled: null, // 空回り防止: aiStep が待ちを返したのに aiHasWork が真だった局面 { pending, fingerprint }
  offeredCounterIds: new Set(), // このターンに人間へ提案済みの対抗カード instanceId（同じ提案の連発防止）
  lastOfferWindow: null, // 最後に提案対象にした応答窓（新しい窓が開いたら再提案を許す）
  errorStreak: 0,
  // 対抗窓改修: 誘発/ライフリンクの対抗窓での方針。"default"=救命時のみ使う／"eager"=検証用に必ず使う。
  counterWindowPolicy: "default",
  errorCount: 0, // 累計のフォールバック発生数（スモークの「例外ゼロ」検証用）
  privateRandom: { fightKey: null, count: 0 }, // CPU 自身の乱数（aiPrivateRandomInt）の対戦内通し番号
  // 難易度（席別）。"beginner"=v1のカジュアルヒューリスティック（既定・従来と完全同一の判断）、
  // "intermediate"=旧上級。共通の判断は aiAdv、追加の上級判断は aiIsAdvanced で分岐し、
  // beginner 側の式には一切触れない＝既存の挙動・テスト・リプレイは不変。
  // 席別なのは「相手ターン中の防御判断（対抗等）はその席の難易度で行う」ため。UIは両席へ同じ値を入れる。
  levels: ["beginner", "beginner"],
  // 上級の個別機能つまみ。既定は全部有効。強さへの寄与を1つずつ計測/切り分けするために外から落とせる。
  // attack は寄与が大きいので細分化して個別に切れるようにする（デッキ相性の切り分け用）。
  advancedFeatures: {
    attack: true, // 攻撃改善の親スイッチ（false で下の4つとも無効）
    attackFutile: true, // 破壊できない攻撃を撃たない
    attackWallPick: true, // 壁処理は打点の低い攻撃者を使う
    attackLethal: true, // センター破壊でリーサルが通る局面を最優先
    attackLink: true, // 連携攻撃を使う
    call: true, charge: true, ability: true, counter: true,
    equip: true, // アイテム装備の評価（打点/防御/多重装備/持ち替え判断）
    size: true, // サイズ枠の管理（実効サイズ・サイズ減少効果）
    flag: true, // 特殊フラッグ（攻撃するフラッグ）での攻撃を使う
  },
};

const AI_LEVELS = ["beginner", "intermediate", "advanced", "expert"];

// 中級以上の判定＋機能フラグ。feature 省略時は難易度だけを見る。
function aiAdv(seat, feature) {
  if ((seat !== 0 && seat !== 1) || aiSession.levels[seat] === "beginner") {
    return false;
  }
  return feature ? aiSession.advancedFeatures?.[feature] !== false : true;
}

// seat 省略時は「どちらかの席が上級なら true」ではなく、既定席(=CPU想定のP2側)ではなく
// 明示 seat を要求する運用にする。seat 不明の箇所では上級分岐を使わない（誤爆防止）。
function aiIsAdvanced(seat) {
  return (seat === 0 || seat === 1) && (aiSession.levels[seat] === "advanced" || aiIsExpert(seat));
}

function aiIsExpert(seat) {
  return (seat === 0 || seat === 1) && aiSession.levels[seat] === "expert";
}

// seat 省略で両席に設定（UI/通常運用）。テストは席別に指定して強さを比較できる。
function aiSetLevel(level, seat) {
  const normalized = AI_LEVELS.includes(level) ? level : "beginner";
  if (seat === 0 || seat === 1) {
    aiSession.levels[seat] = normalized;
  } else {
    aiSession.levels = [normalized, normalized];
  }
  return normalized;
}

// player オブジェクトから席番号を引く（aiPickChargeCard 等、seat を受け取らない関数用）。
function aiSeatOfPlayer(player) {
  const index = state?.players?.indexOf(player);
  return index === 0 || index === 1 ? index : null;
}

function aiEnabled() {
  if (!aiSession.seats[0] && !aiSession.seats[1]) {
    return false;
  }
  if (globalThis.__BUDDYFIGHT_SERVER__ || globalThis.__BUDDYFIGHT_THIN__) {
    return false;
  }
  if (typeof isNetworkConnected === "function" && isNetworkConnected()) {
    return false;
  }
  return true;
}

function isAiSeat(seat) {
  return aiEnabled() && (seat === 0 || seat === 1) && aiSession.seats[seat] === true;
}

function aiHumanSeat() {
  return [0, 1].find((seat) => !isAiSeat(seat)) ?? null;
}

// --------------------------------------------------------------------------
// seam 応答（src/16 chooseCardEntries / src/11 confirmChoiceAsync から呼ばれる）
// --------------------------------------------------------------------------
function aiShouldAnswerPrompt(seat) {
  return isAiSeat(seat);
}

// カード選択への応答。頭脳(aiChooseSelection)の答えを min/max/allowCancel に収めて返す（機構の責務）。
async function aiAnswerSelection(normalized, options) {
  return aiAnswerSelectionSync(normalized, options);
}

// 同期版（R2: src/04 chooseCostEntriesSync の同期コスト選択からも CPU 席の判断を呼べるようにする）。
function aiAnswerSelectionSync(normalized, options) {
  if (options?.counterWindow) {
    // 対抗窓改修: 誘発/ライフリンクの対抗窓は即答する（待たない）。判断に失敗したらパス。
    try {
      return [aiChooseCounterWindowAnswer(normalized, options) || normalized[0]];
    } catch (error) {
      aiSession.errorCount += 1;
      console.error("[AI] 対抗窓の判断に失敗。パスします。", error);
      return [normalized[0]];
    }
  }
  const min = options.min ?? Math.min(1, normalized.length);
  const max = Math.min(options.max ?? min, normalized.length);
  const allowCancel = options.allowCancel !== false;
  let picked;
  try {
    picked = aiChooseSelection(normalized, { ...options, min, max, allowCancel });
  } catch (error) {
    aiSession.errorCount += 1;
    console.error("[AI] 選択の判断に失敗。既定選択へフォールバックします。", error);
    picked = undefined;
  }
  if (picked === null && allowCancel) {
    return null; // 明示的な辞退（任意選択）
  }
  if (!Array.isArray(picked)) {
    picked = [];
  }
  const valid = [];
  for (const entry of picked) {
    if (normalized.includes(entry) && !valid.includes(entry)) {
      valid.push(entry);
    }
  }
  for (const entry of normalized) {
    if (valid.length >= min) break;
    if (!valid.includes(entry)) valid.push(entry);
  }
  return valid.slice(0, Math.max(max, min));
}

// Yes/No 確認への応答。判断に失敗したら「はい」（ソウルガード等を無駄死にさせない側）に倒す。
async function aiAnswerConfirm(owner, message, options = {}) {
  try {
    return Boolean(aiDecideConfirm(owner, message, options));
  } catch (error) {
    aiSession.errorCount += 1;
    console.error("[AI] 確認の判断に失敗。既定(はい)へフォールバックします。", error);
    return true;
  }
}

// 同期版（src/11 tryLeaveFieldReplacementSync・src/13 confirmPrompt の同期確認から CPU 席の判断を呼ぶ）。
function aiAnswerConfirmSync(owner, message, options = {}) {
  try {
    return Boolean(aiDecideConfirm(owner, message, options));
  } catch (error) {
    aiSession.errorCount += 1;
    console.error("[AI] 確認の判断に失敗。既定(はい)へフォールバックします。", error);
    return true;
  }
}

// --------------------------------------------------------------------------
// 駆動（render 末尾から aiOnRender が呼ばれる。テストは __buddyfightAiApi.pump を明示駆動）
// --------------------------------------------------------------------------
function aiOnRender() {
  if (!aiEnabled() || aiSession.running || aiSession.scheduled) {
    return;
  }
  if (!Array.isArray(state?.players) || state.winner || state.resolvingPending) {
    return;
  }
  if (aiSession.waitMs <= 0 || typeof setTimeout !== "function") {
    return; // ヘッドレスは pump 明示駆動（microtask 割り込みでエンジン処理中に干渉しない）
  }
  if (elements.selectionDialog?.open) {
    return; // 人間の選択ダイアログ中は割り込まない（閉じた後の render で再開する）
  }
  if (!aiHasWork()) {
    return;
  }
  aiSession.scheduled = true;
  setTimeout(() => {
    aiSession.scheduled = false;
    aiPump();
  }, Math.min(aiSession.waitMs, 250));
}

// waitMs=0（ヘッドレス/フザー）でも必ず macrotask 境界まで譲る。前の行動が遅延起動した誘発チェーン
// （battleEnd・登場時の「〜をコールする」等の Promise.resolve().then）は microtask 上で走るため、
// Promise.resolve() だけで次の行動に進むと、チェーンの途中（コール先エリアを選んだ後・着地前）に次のコールが
// 割り込み、同じエリアへ二重に着地して先客が消える（上級フザー seed401851 等の card-conservation の正体）。
// 実UI（waitMs=500 の setTimeout）と同じ「チェーン完走後に次の行動」の順序をヘッドレスでも保つ。
function aiWait() {
  if (aiSession.waitMs > 0 && typeof setTimeout === "function") {
    return new Promise((resolve) => setTimeout(resolve, aiSession.waitMs));
  }
  if (typeof setImmediate === "function") {
    return new Promise((resolve) => setImmediate(resolve));
  }
  if (typeof setTimeout === "function") {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }
  return Promise.resolve();
}

// CPUに今やることがあるか（冪等・副作用なし）。
function aiHasWork() {
  if (!aiEnabled() || !Array.isArray(state?.players) || state.players.length < 2 || state.winner) {
    return false;
  }
  if (state.counterWindow && !isAiSeat(state.counterWindow.responder)) {
    return false; // 対抗窓改修: 人間の対抗窓（非モーダル）が開いている間は CPU が割り込まない（CPU 席の窓は即答済み）
  }
  if (hasPendingResolution()) {
    const responder = networkResolutionSeat();
    const declarer = aiPendingDeclarer();
    const pending = aiCurrentPending();
    if (aiIsStalledOn(pending)) {
      return false; // 安全網: aiStep が「待ち」を返したのに aiHasWork が真のままだった局面（空回り防止）
    }
    if (isAiSeat(responder)) {
      if (aiSession.waitingPendings.has(pending)) {
        // 宣言側(人間)の攻撃側対抗を待っている。人間の対抗が尽きたらCPUが解決を引き取る。
        // 判定は aiPendingStep の待機条件と同じ述語（aiShouldWaitForDeclarerCounter）を使う（不一致＝永久待ちの再発防止）。
        return !aiShouldWaitForDeclarerCounter(responder, declarer);
      }
      return true; // CPUが応答側: 対抗するか解決する
    }
    if (isAiSeat(declarer) && !isAiSeat(responder)) {
      // CPU発の宣言で人間が応答側: 使える対抗が無ければ自動解決してテンポを保つ（Q11と同思想）
      return !aiHumanHasUsableCounter(responder);
    }
    return false;
  }
  const windowEvent = aiOpenResponseWindow();
  if (windowEvent && !aiSession.handledWindows.has(windowEvent)) {
    if ([0, 1].some((seat) => isAiSeat(seat) && aiEnumerateWindowCounters(seat).length > 0)) {
      return true;
    }
  }
  return isAiSeat(state.active); // 自ターンの駆動（人間への対抗提案は aiTurnStep が行う）
}

async function aiPump() {
  if (!aiEnabled() || aiSession.running) {
    return;
  }
  aiSession.running = true;
  let guard = 0;
  try {
    while (aiEnabled() && Array.isArray(state?.players) && !state.winner && !state.resolvingPending && aiHasWork()) {
      if ((guard += 1) > 20000) {
        console.error("[AI] pump の安全上限に達したため停止します。");
        break;
      }
      await aiWait();
      let progressed = false;
      try {
        progressed = await aiStep();
        aiSession.errorStreak = 0;
      } catch (error) {
        aiSession.errorStreak += 1;
        aiSession.errorCount += 1;
        console.error("[AI] 行動中に例外。合法な既定行動へフォールバックします。", error);
        try {
          await aiForceAdvance();
          progressed = true;
        } catch (advanceError) {
          console.error("[AI] 進行フォールバックにも失敗。停止します。", advanceError);
          break;
        }
        if (aiSession.errorStreak >= 5) {
          console.error("[AI] 連続エラーが多いため停止します。");
          break;
        }
      }
      if (!progressed) {
        // 一般ガード（T1 デッドロックの再発防止）: aiStep が「待ち」を返したのに aiHasWork が真のままだと、
        // render→aiOnRender→pump が同じ局面で永久に空回りする（操作ロックの点滅）。その局面を記録して
        // aiHasWork を偽に倒し、不整合は console.error で可視化する（フザーは console.error を失敗として拾う）。
        if (hasPendingResolution() && aiHasWork()) {
          aiMarkStalled(aiCurrentPending());
          console.error("[AI] 対抗確認で待機と aiHasWork が不整合（空回り防止のため待機に倒します）。");
        }
        break; // 人間の入力待ち等。次の render で再開する
      }
    }
    // 保存則（fuzzer seed302/685）: 決着(winner成立)でループを抜けた時、宣言直後で宙吊りのままの
    // pendingAction が残っていると、その札（removeSelectedFromHand で手札から抜いた本体＋ソウル）が
    // どのゾーンにも属さず物理消失する（終局後は pump も対抗UIも解決を回さない）。resolveDeclarationIfGameEnded
    // は「このカードのコストで敗北条件を跨いだ」型を宣言時に拾うが、「別カードが先にデッキを0にした後に宣言し、
    // その宣言のコスト検査で決着が判明」型は宣言時点で跨がないため拾えない。ここで正規ゾーンへ着地させる
    // （魔法→ドロップ・コール→場・装備→アイテム枠等、既存の resolvePendingResolution 経路をそのまま使う）。
    // 空デッキ前提の内部テストは pump を回さないためこの安全網の影響を受けない（挙動不変）。
    if (state?.winner && state.pendingAction && !state.resolvingPending) {
      try {
        await resolvePendingResolution();
      } catch (error) {
        console.error("[AI] 終局時の宙吊り宣言の着地中に例外。", error);
      }
    }
  } finally {
    aiSession.running = false;
    try {
      render(); // 操作ロックの解除を画面へ反映（running 中の render はロック表示のままのため）
    } catch (error) {
      // render 不能な環境（極小スタブ等）では無視
    }
  }
}

// 1判断=1行動。true を返すと pump が継続、false は「人間待ち」。
async function aiStep() {
  aiResetTurnScope();
  aiSettleDeclarationProbes();
  if (hasPendingResolution()) {
    return aiPendingStep();
  }
  const windowEvent = aiOpenResponseWindow();
  if (windowEvent && !aiSession.handledWindows.has(windowEvent)) {
    const acted = await aiWindowStep(windowEvent);
    if (acted) {
      return true;
    }
  }
  if (isAiSeat(state.active)) {
    return aiTurnStep();
  }
  return false;
}

// --------------------------------------------------------------------------
// 対抗ミニループ（pendingAction / pendingAttack）
// --------------------------------------------------------------------------
async function aiPendingStep() {
  aiResetTurnScope();
  const responder = networkResolutionSeat();
  const declarer = aiPendingDeclarer();
  if (isAiSeat(responder)) {
    const counters = aiEnumerateCounters(responder).filter(
      (counter) => !aiSession.failedActionKeys.has(aiCounterKey(counter)),
    );
    const pick = aiChooseCounter(counters, responder);
    if (pick) {
      const before = aiStateFingerprint();
      await aiExecuteCounter(pick);
      if (aiStateFingerprint() === before) {
        // 特殊コスト等で不発（状態不変）→ 同一ターン内は再選択しない（不発対抗の無限再選択＝凍結防止）
        aiSession.failedActionKeys.add(aiCounterKey(pick));
      } else {
        aiNoteDeclaration(aiCounterKey(pick), before); // 宣言→解決で何も起きなかった対抗も再選択しない
      }
      return true;
    }
    // 攻撃への【対抗】は宣言側(攻撃側)にも機会がある(ver2.05・エンジンも対応)。人間の攻撃側対抗が
    // 残っているなら解決せず待つ（人間は対抗カードを使うか「解決」を押す）。
    // pendingAction は宣言側が自分の行動に対抗できない（usePendingActionCounterCard が responder 限定）ため即解決してよい
    // （T1: 人間が自分の攻撃中に宣言した【対抗】= 攻撃の上に積まれた pendingAction も即解決。以前は pendingAttack だけで
    //  判定して待ちに入り、waitingPendings には pendingAttack を、aiHasWork は pendingAction で照合＝永久に空回りした）。
    // CPU(応答側)が既に対抗を使った後は「対抗の対抗」は不可のため待たずに解決する。
    if (aiShouldWaitForDeclarerCounter(responder, declarer)) {
      aiSession.waitingPendings.add(aiCurrentPending()); // aiHasWork と同じキー（今の pending）で記帳する
      return false;
    }
    await resolvePendingResolution();
    return true;
  }
  if (isAiSeat(declarer) && !isAiSeat(responder)) {
    if (!aiHumanHasUsableCounter(responder)) {
      await resolvePendingResolution();
      return true;
    }
    return false; // 人間の対抗 or 解決ボタン待ち
  }
  return false;
}

// 今の対抗確認の対象（入れ子なら上に積まれた pendingAction）。aiHasWork / aiPendingStep で同じキーを使う。
function aiCurrentPending() {
  return state.pendingAction || state.pendingAttack || null;
}

function aiPendingDeclarer() {
  if (state.pendingAction) return state.pendingAction.owner;
  return state.pendingAttack ? state.pendingAttack.attackerOwner : null;
}

// CPU が応答側の対抗確認で「宣言側(人間)の攻撃側【対抗】」を待つべきか（aiPendingStep と aiHasWork の共通述語）。
// 待つのは pendingAttack 単独（入れ子の pendingAction 無し）の時だけ。pendingAction は宣言側が対抗できない。
function aiShouldWaitForDeclarerCounter(responder, declarer) {
  return Boolean(
    !state.pendingAction &&
      state.pendingAttack &&
      Number.isInteger(declarer) &&
      !isAiSeat(declarer) &&
      !state.pendingAttack.counterUsed?.[responder] &&
      aiEnumerateCounters(declarer).length > 0,
  );
}

// 空回り防止の記帳（pending オブジェクト＋状態フィンガープリント）。人間が何かすれば（対抗の宣言・解決）
// pending かフィンガープリントが変わるので自動的に解ける。
function aiMarkStalled(pending) {
  aiSession.stalled = pending ? { pending, fingerprint: aiStateFingerprint() } : null;
}

function aiIsStalledOn(pending) {
  const stalled = aiSession.stalled;
  if (!stalled || !pending || stalled.pending !== pending) {
    return false;
  }
  if (stalled.fingerprint !== aiStateFingerprint()) {
    aiSession.stalled = null;
    return false;
  }
  return true;
}

function aiCounterKey(counter) {
  return `counter:${counter.card.instanceId}`;
}

function aiHumanHasUsableCounter(seat) {
  return aiEnumerateCounters(seat).length > 0;
}

// pending 中に seat が使える【対抗】を列挙する（手札/場・ソウル/ドロップ。エンジン自身の可否関数のみ使用）。
// 手札対抗はコスト支払可否も確認する（支払えない対抗を選んで不発→無限再選択、の凍結防止）。
// 可否関数は state.selected の zone/owner 文脈に依存するため、必ず aiWithSelected で包んで評価する。
function aiEnumerateCounters(seat) {
  const player = state.players[seat];
  if (!player) {
    return [];
  }
  // 手番/応答者ガード（エンジンの canUseSelectedCard・findUsableDropAbilities と同じ規約）: 攻撃中は攻撃側/防御側、
  // 行動の対抗確認中は応答側だけが【対抗】を使える。宣言側は自分の pendingAction に対抗できない。
  const mayAct = state.pendingAction
    ? seat === state.pendingAction.responder
    : state.pendingAttack
      ? [state.pendingAttack.attackerOwner, state.pendingAttack.defender].includes(seat)
      : false;
  if (!mayAct) {
    return [];
  }
  // 宣言中のカード自身（場の【対抗】【起動】は1ターン1回の記帳が解決時のため、宣言中は「まだ使える」に見える）は除く。
  const declaredCard = state.pendingAction?.card || null;
  const counters = [];
  for (const card of player.hand) {
    if (card === declaredCard) continue;
    const usable = aiWithSelected({ source: "hand", owner: seat, instanceId: card.instanceId }, () => {
      const ability = findUsableHandAbility(card, { counterOnly: true });
      if (!ability || !canUseCounterEffect(seat, selectedCounterKind(card))) {
        return false;
      }
      return aiCanPayAbilityCost(player, card, ability);
    });
    if (usable) {
      counters.push({ type: "hand", seat, card });
    }
  }
  for (const zone of Object.keys(player.field)) {
    const card = player.field[zone];
    if (!card || card === declaredCard) continue;
    // 場は【対抗】能力に限り、対抗の使用可否（counterUsed・対抗ロック）までエンジンの canUseCounterEffect で見る
    // （以前は findUsableFieldAbilities だけ＝対抗でない起動・使用済みの側まで「人間の対抗が残っている」に数えた）。
    const usable = aiWithSelected({ source: "field", owner: seat, zone, instanceId: card.instanceId }, () =>
      findUsableFieldAbilities(card, seat).some((ability) => isCounterAbility(ability)) &&
      canUseCounterEffect(seat, selectedCounterKind(card)),
    );
    if (usable) {
      counters.push({ type: "field", seat, zone, card });
    }
  }
  for (const card of player.drop) {
    if (card === declaredCard) continue;
    const usable = aiWithSelected({ source: "drop", owner: seat, instanceId: card.instanceId }, () =>
      findUsableDropAbilities(card, seat).some((ability) => isCounterAbility(ability)) &&
      canUseCounterEffect(seat, selectedCounterKind(card)),
    );
    if (usable) {
      counters.push({ type: "drop", seat, card });
    }
  }
  return counters;
}

// 能力コストの支払可否（判定不能な特殊コストは「支払える」に倒し、実行失敗はブラックリストで吸収）。
function aiCanPayAbilityCost(player, card, ability) {
  try {
    const costSteps = adjustedAbilityCostSteps(player, card, ability);
    // canPayStructuredCost は {ok, reason} を返す（オブジェクトのまま返すと常に真になる）。
    // allowInteractiveSelection: 実支払い(payStructuredCostWithSelection)と同条件で判定する
    // （dropOwnMonster 等の選択型コストは候補があれば支払えるとみなす。選択自体は seam でAIが答える）。
    return canPayStructuredCost(player, costSteps, {
      sourceCard: card,
      selectedCard: card,
      allowInteractiveSelection: true,
    }).ok;
  } catch (error) {
    return true;
  }
}

// カード級コスト（コール等）の支払可否。
function aiCanPayCardCost(player, card, purpose) {
  try {
    // cardCostSteps は {exists, steps} ラッパー（steps は adjustedCostSteps 適用済み）を返すため、
    // エンジン本体と同じ canPayCardCost（構造化＋legacyコスト両対応）で判定して .ok を返す。
    return canPayCardCost(player, card, purpose, card, { allowInteractiveSelection: true }).ok;
  } catch (error) {
    return true;
  }
}

async function aiExecuteCounter(pick) {
  if (pick.type === "hand") {
    state.selected = { source: "hand", owner: pick.seat, instanceId: pick.card.instanceId };
  } else if (pick.type === "field") {
    state.selected = { source: "field", owner: pick.seat, zone: pick.zone, instanceId: pick.card.instanceId };
  } else {
    state.selected = { source: "drop", owner: pick.seat, instanceId: pick.card.instanceId };
  }
  if (pick.expertAbility) await expertUse(pick.seat,pick.expertAbility);
  else await useCardAction();
}

// --------------------------------------------------------------------------
// 応答窓（counterEventWindow / destroyedEventWindow / enteredEventWindow）= Q11
// --------------------------------------------------------------------------
function aiOpenResponseWindow() {
  return state.counterEventWindow || state.destroyedEventWindow || state.enteredEventWindow || null;
}

// pending が無いタイミングで seat が使える手札対抗を列挙（エンジンの canUseCounterPlayCard と同一判定）。
// 応答窓（被ダメ時等）専用ではなく、フリータイミング対抗も条件を満たせばここに載る。コスト支払可否も確認。
function aiEnumerateWindowCounters(seat) {
  const player = state.players[seat];
  if (!player || hasPendingResolution()) {
    return [];
  }
  const counters = [];
  for (const card of player.hand) {
    const usable = aiWithSelected({ source: "hand", owner: seat, instanceId: card.instanceId }, () => {
      if (!canUseCounterPlayCard(card)) {
        return false;
      }
      const ability = findUsableHandAbility(card, { counterOnly: true });
      return ability ? aiCanPayAbilityCost(player, card, ability) : false;
    });
    if (usable) {
      counters.push({ type: "hand", seat, card });
    }
  }
  return counters;
}

async function aiWindowStep(windowEvent) {
  // CPU応答側: 窓対抗を自動判断（人間→CPU方向、CPU vs CPU も含む）。
  // 人間応答側への提案はターン駆動側（aiTurnStep）が担う。
  for (const seat of [0, 1]) {
    if (!isAiSeat(seat)) continue;
    const counters = aiEnumerateWindowCounters(seat);
    if (!counters.length) continue;
    const pick = aiChooseWindowCounter(counters, seat);
    aiSession.handledWindows.add(windowEvent);
    if (pick) {
      await aiExecuteCounter(pick);
      return true;
    }
  }
  aiSession.handledWindows.add(windowEvent);
  return false; // 誰も使わない → そのままターン駆動へ（窓は次の行動で自然失効）
}

// 人間へ【対抗】の使用機会をブロッキング確認で提案する（応答窓＋フリータイミング共通。F4/Q11）。
async function aiOfferHumanCounters(humanSeat, counters) {
  const passEntry = {
    pass: true,
    card: { name: "対抗しない", rules: [], attributes: [], keywords: [], costs: {} },
  };
  const entries = [...counters.map((counter) => ({ card: counter.card, counter })), passEntry];
  // この提案は CPU 駆動側の UI であってエンジンのプロンプトではない（再生時は CPU が動かず二度と問われない）。
  // 記録 seam(chooseCardEntries) を通すと step 境界の外の応答として setupResponses に積まれ再生不能になるため、
  // 記録/再生を経由しない Impl を直接呼ぶ（使うと決めた対抗は aiExecuteCounter→useCardAction の step として記録される）。
  const selected = await chooseCardEntriesImpl(entries, {
    title: "対抗タイミング",
    lead: "CPUの手番中ですが、今あなたが使える【対抗】カードがあります。使うカードを選ぶか、「対抗しない」を選んでください。",
    min: 1,
    max: 1,
    forceDialog: true,
    allowCancel: false,
    promptSeat: humanSeat,
  });
  const chosen = selected?.[0];
  if (chosen && !chosen.pass && chosen.counter) {
    await aiExecuteCounter(chosen.counter);
  }
}

// --------------------------------------------------------------------------
// ターン駆動（フェイズ骨格＋列挙→採点→実行の反復。ADVANCE が常に候補=停止性保証）
// --------------------------------------------------------------------------
function aiResetTurnScope() {
  const key = `${state.turnCount}:${state.active}`;
  if (aiSession.turnKey !== key) {
    aiSession.turnKey = key;
    aiSession.actionCount = 0;
    aiSession.failedActionKeys = new Set();
    aiSession.declarationProbes = [];
    aiSession.usedOnceKeys = new Set();
    aiSession.offeredCounterIds = new Set();
    aiSession.lastOfferWindow = null;
  }
}

async function aiTurnStep() {
  const seat = state.active;
  aiResetTurnScope();
  aiSession.actionCount += 1;
  if (aiSession.actionCount > aiSession.actionCap) {
    await aiForceAdvance();
    return true;
  }
  // 人間の【対抗】機会（F4/Q11統合）: 応答窓 or フリータイミングで人間が使える手札対抗が
  // 新しく現れたら、次の行動（=窓の失効）より前にブロッキング確認を一度だけ出す。
  const humanSeat = aiHumanSeat();
  // 対抗窓改修: 人間が「このターンはパス」を選んだターンは、CPU 手番中のフリータイミング提案も出さない。
  if (humanSeat !== null && !(typeof counterWindowPassedThisTurn === "function" && counterWindowPassedThisTurn(humanSeat))) {
    const windowEvent = aiOpenResponseWindow();
    if (windowEvent && windowEvent !== aiSession.lastOfferWindow) {
      aiSession.lastOfferWindow = windowEvent;
      aiSession.offeredCounterIds = new Set(); // 新しい窓が開いたら同じカードでも再提案を許す
    }
    const counters = aiEnumerateWindowCounters(humanSeat);
    const fresh = counters.filter((counter) => !aiSession.offeredCounterIds.has(counter.card.instanceId));
    if (fresh.length) {
      counters.forEach((counter) => aiSession.offeredCounterIds.add(counter.card.instanceId));
      await aiOfferHumanCounters(humanSeat, counters);
      return true;
    }
  }
  switch (state.phase) {
    case "draw":
      await drawAction();
      return true;
    case "charge":
      return aiChargeStep(seat);
    case "main":
      return aiMainStep(seat);
    case "attack":
      return aiAttackStep(seat);
    case "final":
      return aiFinalStep(seat);
    default:
      return false; // "defense" は pendingAttack 中= aiPendingStep 側で扱う
  }
}

async function aiChargeStep(seat) {
  const player = state.players[seat];
  const pick = aiPickChargeCard(player);
  if (!pick) {
    await goMainPhase();
    return true;
  }
  state.selected = { source: "hand", owner: seat, instanceId: pick.instanceId };
  await chargeAction();
  return true;
}

async function aiMainStep(seat) {
  const actions = aiEnumerateMainActions(seat).filter((action) => !aiSession.failedActionKeys.has(action.key));
  const best = aiIsExpert(seat) ? expertPlanMain(seat, actions) : aiPickBestAction(actions);
  if (!best) {
    await goAttackPhase();
    return true;
  }
  await aiExecuteAction(best);
  return true;
}

async function aiAttackStep(seat) {
  // MR19-1: アタックフェイズ中に使える起動能力も候補に入れる。
  // 以前はここで攻撃しか列挙しておらず、timing:["attack"] の起動能力（暦級五番艦 サツキの
  // 「メインフェイズかアタックフェイズ中、ソウルの《艦載機》をコールする」等）は
  // メインの列挙でもタイミング不一致で弾かれ、CPU が一度も使えなかった。
  const actions = [
    ...aiEnumerateAttacks(seat),
    ...aiEnumerateFieldAbilities(seat),
  ].filter((action) => !aiSession.failedActionKeys.has(action.key));
  const best = aiIsExpert(seat) ? expertPlanAttack(seat, actions) : aiPickBestAction(actions);
  if (!best) {
    await goFinalPhase();
    return true;
  }
  await aiExecuteAction(best);
  return true;
}

async function aiFinalStep(seat) {
  const player = state.players[seat];
  for (const card of player.hand) {
    const key = `final:${card.instanceId}`;
    if (aiSession.failedActionKeys.has(key)) continue;
    const ability = aiWithSelected({ source: "hand", owner: seat, instanceId: card.instanceId }, () =>
      findUsableHandAbility(card),
    );
    if (!ability || !aiShouldUseFinalCard(seat, card, ability)) continue;
    await aiExecuteAction({
      key,
      score: 1,
      exec: async () => {
        state.selected = { source: "hand", owner: seat, instanceId: card.instanceId };
        elements.effectTarget.value = "";
        await useCardAction();
      },
    });
    return true;
  }
  // 必殺モンスター(DDD): 自分のファイナルフェイズにのみコール可（1ターン1枚）。
  // コール可能なら貪欲にコールする（デッキのフィニッシャーである前提の近似）。
  if ((state.impactMonsterCallsThisTurn?.[seat] || 0) < 1) {
    const calls = [];
    for (const card of player.hand) {
      if (card.type !== "impactMonster" || card.cannotCallNormally) continue;
      if (!aiCanPayCardCost(player, card, "call")) continue;
      if (!aiCallDeclarable(seat, card)) continue; // pt-final(3)
      if (card.callStack) {
        // 重ねコール: 有効な重ね先ごとに列挙（メインフェイズのコール列挙と同じF7方式）。
        const bases = aiWithSelected({ source: "hand", owner: seat, instanceId: card.instanceId }, () => {
          try {
            return effectTargetCandidates(card) || [];
          } catch (error) {
            return [];
          }
        });
        for (const base of bases) {
          if (base.owner !== seat || !base.zone || isCallZoneBlocked(seat, card, base.zone)) continue;
          calls.push(aiCallAction(seat, card, base.zone, { stack: true, base }));
        }
        // callStack.optional（「１枚まで」型）は重ねずに通常コールも可。重ね先が無くてもコールできる。
        if (card.callStack.optional) {
          for (const zone of fieldZones) {
            if (player.field[zone]) continue;
            if (isCallZoneBlocked(seat, card, zone)) continue; // pt-final(3)
            calls.push(aiCallAction(seat, card, zone, {}));
          }
        }
        continue;
      }
      for (const zone of fieldZones) {
        if (player.field[zone]) continue;
        if (isCallZoneBlocked(seat, card, zone)) continue; // pt-final(3)
        calls.push(aiCallAction(seat, card, zone, {}));
      }
    }
    const bestCall = aiPickBestAction(calls.filter((action) => !aiSession.failedActionKeys.has(action.key)));
    if (bestCall) {
      await aiExecuteAction(bestCall);
      return true;
    }
  }
  // ファイナルフェイズ中の攻撃は canDeclareAttackInFinal（必殺モンスター等）に限定（src/09 と同じゲート）。
  const finalAttacks = aiEnumerateAttacks(seat, (card) => canDeclareAttackInFinal(card)).filter(
    (action) => !aiSession.failedActionKeys.has(action.key),
  );
  const bestAttack = aiPickBestAction(finalAttacks);
  if (bestAttack) {
    await aiExecuteAction(bestAttack);
    return true;
  }
  await endTurn();
  return true;
}

// 実行して状態が変わらなければ、その行動キーを同一ターン内でブラックリスト化（同じ無効行動の無限反復を防ぐ）。
async function aiExecuteAction(action) {
  const before = aiStateFingerprint();
  await action.exec();
  if (aiStateFingerprint() === before) {
    aiSession.failedActionKeys.add(action.key);
  } else {
    aiNoteDeclaration(action.key, before);
  }
}

// 空打ち防止（木村夏樹 bf-s-ub-c03-0030 型）: 宣言(pendingAction)を伴う行動は exec 直後には「宣言中」で状態が
// 変わって見えるため、上の即時判定では不発を検出できない。解決後に宣言前と同じ局面へ戻っていたら
// （解決で中断→手札へ戻す等＝何も起きなかった）、同じ行動を同一ターン内は再試行しない
// （以前は「使える」と判定される限り 1 ターンに数百回 宣言→取りやめ を繰り返した）。
function aiNoteDeclaration(key, before) {
  const pending = state.pendingAction;
  if (pending && key) {
    aiSession.declarationProbes.push({ key, before, pending, turnKey: aiSession.turnKey });
  }
}

function aiSettleDeclarationProbes() {
  const probes = aiSession.declarationProbes;
  if (!probes.length) {
    return;
  }
  const remaining = [];
  const fingerprint = aiStateFingerprint();
  for (const probe of probes) {
    if (probe.turnKey !== aiSession.turnKey) continue; // ターンが変わった（記帳は破棄）
    if (state.pendingAction === probe.pending || (state.resolvingPending && state.pendingAction)) {
      remaining.push(probe); // まだ解決していない
      continue;
    }
    if (fingerprint === probe.before) {
      aiSession.failedActionKeys.add(probe.key);
    }
  }
  aiSession.declarationProbes = remaining;
}

// 例外・行動数上限時の「必ず前へ進む」既定行動（全て正規APIの範囲＝合法）。
async function aiForceAdvance() {
  if (hasPendingResolution()) {
    if (isAiSeat(networkResolutionSeat())) {
      await resolvePendingResolution();
    }
    return;
  }
  switch (state.phase) {
    case "draw":
      await drawAction();
      return;
    case "charge":
      await goMainPhase();
      return;
    case "main":
      await goAttackPhase();
      return;
    case "attack":
      await goFinalPhase();
      return;
    case "final":
      await endTurn();
      return;
    default:
      return;
  }
}

// --------------------------------------------------------------------------
// 合法手の列挙（Q12: 全行動種。既存のエンジン可否関数だけで判定する）
// --------------------------------------------------------------------------
// 場の起動能力の列挙（ソウル能力・星合体含む。同一カードは1ターン1回まで=連打防止）。
// findUsableFieldAbilities が「今のフェイズで使えるか」まで見るので、メイン/アタックの両方から同じ関数を呼べる
// （timing:["attack"] の能力はアタックフェイズでだけ候補に出る）。
function aiEnumerateFieldAbilities(seat) {
  const player = state.players[seat];
  const actions = [];
  if (!player) return actions;
  for (const zone of Object.keys(player.field)) {
    const card = player.field[zone];
    if (!card) continue;
    // 対抗列挙・攻撃対象列挙と同様に aiWithSelected で state.selected を仮設定して列挙する。
    // 『搭乗』『変身』の -field 起動は sourceZoneIn:[left/center/right] を持ち、その条件は state.selected?.zone を
    // 見る。プランニング中 state.selected=null のまま findUsableFieldAbilities を呼ぶと、場のモンスターからの
    // 搭乗/変身が候補に一切現れず（exec 側は selected を設定するのに列挙側だけ包み忘れていた非対称）、CPU が
    // 場からの搭乗/変身を永久に選べなかった。
    const abilities = aiWithSelected(
      { source: "field", owner: seat, zone, instanceId: card.instanceId },
      () => findUsableFieldAbilities(card, seat),
    );
    if (!abilities.length) continue;
    if (aiIsExpert(seat)) {
      actions.push(...expertFieldActions(seat, zone, card, abilities));
      continue;
    }
    const key = `field:${card.instanceId}`;
    if (aiSession.usedOnceKeys.has(key)) continue;
    actions.push({
      key,
      score: aiScoreFieldAbility(seat, card, abilities),
      exec: async () => {
        aiSession.usedOnceKeys.add(key);
        state.selected = { source: "field", owner: seat, zone, instanceId: card.instanceId };
        elements.effectTarget.value = "";
        await useCardAction();
      },
    });
  }
  return actions;
}

// pt-final(3): 通常コールの宣言段ゲート（callMonster src/07 と同基準）を CPU の列挙段で先に判定する。
function aiCallDeclarable(seat, card) {
  return aiWithSelected({ source: "hand", owner: seat, instanceId: card.instanceId }, () => {
    if (!checkCardConditions(card.callConditions, seat)) return false;
    if (typeof isCallRestricted === "function" && isCallRestricted(seat, card)) return false;
    if (typeof isCallCountLimitedThisTurn === "function" && isCallCountLimitedThisTurn(seat, card)) return false;
    if (typeof isCallCountCappedThisTurn === "function" && isCallCountCappedThisTurn(seat)) return false;
    return true;
  });
}

function aiEnumerateMainActions(seat) {
  const player = state.players[seat];
  const actions = [];
  const usableHand = new Set();
  // 手札使用（魔法・必殺技・手札起動能力=搭乗/変身。finder が条件/対象/タイミングを検証済み）
  for (const card of player.hand) {
    const ability = aiWithSelected({ source: "hand", owner: seat, instanceId: card.instanceId }, () =>
      aiIsExpert(seat) ? expertHandAbility(seat, card) : findUsableHandAbility(card),
    );
    // 『設置』は手札起動を持たず、castSpell から直接 castSetSpell に進む。
    const setSpell = !ability && aiIsExpert(seat) && expertCanSet(seat,card);
    if (!ability && !setSpell) continue;
    usableHand.add(card.instanceId);
    actions.push({
      key: `use:${card.instanceId}`,
      ability,
      score: setSpell ? 22 : aiScoreHandUse(seat, card, ability),
      exec: async () => {
        state.selected = { source: "hand", owner: seat, instanceId: card.instanceId };
        elements.effectTarget.value = "";
        if (ability && aiIsExpert(seat)) await expertUse(seat, ability);
        else await useCardAction();
      },
    });
  }
  // コール（重ねコール含む）＋バディコール。支払えないコールは列挙しない
  // （F2: 支払い不能バディコールの宣言⇄解除ループ防止。特殊コストの判定不能は列挙に倒す）。
  for (const card of player.hand) {
    if (!isCallableMonster(card) || card.cannotCallNormally) continue;
    if (card.type === "impactMonster") continue; // 必殺モンスターはファイナルフェイズ限定（aiFinalStep で扱う）
    if (!aiCanPayCardCost(player, card, "call")) continue;
    // pt-final(3): callMonster が宣言時に弾く条件（callConditions＝無限ロボ マセマティック等の「〜の時だけコール
    // できる」、継続コール制限、同名/総枚数上限）を列挙段で落とす。以前は毎回宣言→「コール条件を満たして
    // いません」のログを出して失敗し、CPU が同じ失敗コールを繰り返していた。
    if (!aiCallDeclarable(seat, card)) continue;
    const buddyable = !player.partnerCalled && isBuddyCard(player, card);
    if (card.callStack) {
      // 重ねコール: 有効な重ね先（効果対象候補）ごとに列挙し、exec で effectTarget に重ね先を指定する（F7）。
      const bases = aiWithSelected({ source: "hand", owner: seat, instanceId: card.instanceId }, () => {
        try {
          return effectTargetCandidates(card) || [];
        } catch (error) {
          return [];
        }
      });
      for (const base of bases) {
        if (base.owner !== seat || !base.zone || isCallZoneBlocked(seat, card, base.zone)) continue;
        actions.push(aiCallAction(seat, card, base.zone, { stack: true, base }));
      }
      // callStack.optional（「１枚まで」型）は重ねずに空きエリアへの通常コールも可。
      // 重ね先が無い/選ばない場合の経路を AI にも開く（callMonster 側の optional 分岐と対応）。
      if (card.callStack.optional) {
        for (const zone of fieldZones) {
          if (player.field[zone]) continue;
          if (isCallZoneBlocked(seat, card, zone)) continue; // pt-final(3): コールできないエリアは列挙しない
          actions.push(aiCallAction(seat, card, zone, {}));
          if (buddyable) {
            actions.push(aiCallAction(seat, card, zone, { buddy: true }));
          }
        }
      }
      continue;
    }
    for (const zone of fieldZones) {
      if (player.field[zone]) continue;
      if (isCallZoneBlocked(seat, card, zone)) continue; // pt-final(3): センター専用/センター禁止等のエリアは列挙しない
      actions.push(aiCallAction(seat, card, zone, {}));
      if (buddyable) {
        actions.push(aiCallAction(seat, card, zone, { buddy: true }));
      }
    }
  }
  // アイテム装備（手札能力として使えないアイテムの通常装備経路）
  for (const card of player.hand) {
    if (card.type !== "item" || usableHand.has(card.instanceId)) continue;
    if (aiIsExpert(seat) && (card.equipOnlyByAbility || !aiWithSelected(
      {source:"hand", owner:seat, instanceId:card.instanceId},
      () => checkCardConditions(card.equipConditions || [],seat) && aiCanPayCardCost(player,card,"equip")
    ))) continue;
    actions.push({
      key: `equip:${card.instanceId}`,
      score: aiScoreEquip(seat, card),
      exec: async () => {
        state.selected = { source: "hand", owner: seat, instanceId: card.instanceId };
        elements.effectTarget.value = "";
        await useCardAction();
      },
    });
  }
  // MR15-2『着任』: キーワード駆動でアイテム枠へ出すモンスター（サツキ系＝X-UB02/X-CBT01 の《戦艦》の主役）。
  // 能力オブジェクトを持たない（keywords:["arrival"]）ので findUsableHandAbility では拾えず、上の装備列挙は
  // type==="item" 限定、コール列挙はサイズ5で必ず枠超過。結果として CPU はこのカードを一度も選べなかった
  // ＝テーマの中心札が盤面に出ない。useCardAction は hasKeyword(card,"arrival") で arriveCard へ分岐するので、
  // 通常装備と同じ実操作経路（selected→useCardAction）で列挙する。
  for (const card of player.hand) {
    if (usableHand.has(card.instanceId)) continue;
    if (typeof hasKeyword !== "function" || !hasKeyword(card, "arrival")) continue;
    // フラッグのワールド外のカードは使えない（useCardAction が拒否する）。無駄な試行を作らない。
    if (typeof canUseCardForFlag === "function" && !canUseCardForFlag(player, card)) continue;
    if (!aiCanPayCardCost(player, card, "arrival")) continue;
    actions.push({
      key: `arrive:${card.instanceId}`,
      score: aiScoreArrival(seat, card),
      exec: async () => {
        state.selected = { source: "hand", owner: seat, instanceId: card.instanceId };
        elements.effectTarget.value = "";
        await useCardAction();
      },
    });
  }
  // 場の起動能力（ソウル能力・星合体含む）。メインとアタックで同じ列挙を使う（MR19-1）。
  actions.push(...aiEnumerateFieldAbilities(seat));
  // ドロップ起動能力
  for (const card of player.drop) {
    const key = `drop:${card.instanceId}`;
    if (aiSession.usedOnceKeys.has(key)) continue;
    if (!findUsableDropAbilities(card, seat).length) continue;
    actions.push({
      key,
      score: aiScoreDropAbility(seat, card),
      exec: async () => {
        aiSession.usedOnceKeys.add(key);
        // R10: 人間/権威版と同じ実操作経路（selected=drop → useCardAction）を通す。ローカル記録では
        // useCardAction が "use" step として刻まれ、再生でも同じ経路で再現される（useDropAbilityAction 直叩きは
        // step 境界の外＝記録されず、CPU 対戦のリプレイが必ずズレていた）。
        state.selected = { source: "drop", owner: seat, instanceId: card.instanceId };
        elements.effectTarget.value = "";
        await useCardAction();
      },
    });
  }
  return actions;
}

function aiCallAction(seat, card, zone, options) {
  const key = options.buddy
    ? `buddycall:${card.instanceId}:${zone}`
    : options.stack
      ? `call-stack:${card.instanceId}:${zone}`
      : `call:${card.instanceId}:${zone}`;
  return {
    key,
    score: aiScoreCall(seat, card, zone, options),
    exec: async () => {
      state.selected = { source: "hand", owner: seat, instanceId: card.instanceId };
      // 重ねコールは getStackCallTarget が効果対象を参照するため、重ね先を明示指定する（F7）。
      elements.effectTarget.value = options.base ? encodeTarget(options.base.owner, options.base.zone) : "";
      if (options.buddy && state.buddyCallDeclared !== card.instanceId) {
        // R10: 宣言は記録される実操作 partnerCall（"buddy" step）で行う（state 直代入は step 外＝リプレイで再現されない）。
        // 既に同じカードで宣言済みならトグルしない（コール失敗→再試行で宣言が解除されフィンガープリントが
        // 毎回変わりブラックリストが効かない=F2のループを、従来の明示代入と同じく防ぐ）。
        partnerCall();
      }
      await callMonster(zone);
    },
  };
}

function aiEnumerateAttacks(seat, attackerFilter) {
  if (aiIsExpert(seat) && state.turnCount===1 && state.attacksThisTurn>=1) return [];
  const player = state.players[seat];
  const actions = [];
  const singles = []; // 上級の連携攻撃列挙で再利用する「単騎で攻撃できるカード」
  for (const zone of Object.keys(player.field)) {
    const card = player.field[zone];
    if (!card || card.used) continue;
    if (aiIsExpert(seat) && effectiveCardType(card) === "spell") continue;
    if (attackerFilter && !attackerFilter(card)) continue; // ファイナルフェイズの必殺モンスター限定攻撃(aiFinalStep)用
    if (!canDeclareAttack({ owner: seat, zone, card })) continue;
    const targets = aiWithSelected({ source: "field", owner: seat, zone, instanceId: card.instanceId }, () =>
      computeAttackTargetCandidates(),
    );
    singles.push({ zone, card, targets });
    for (const target of targets) {
      actions.push({
        key: `attack:${card.instanceId}:${target.value}`,
        score: aiScoreAttack(seat, card, target),
        exec: async () => {
          aiClearLinkAttackers(seat);
          state.selected = { source: "field", owner: seat, zone, instanceId: card.instanceId };
          render(); // attackTarget の option を最新化してから対象を指定する
          elements.attackTarget.value = target.value;
          await attackAction();
        },
      });
    }
  }
  if (aiAdv(seat, "attack") && aiAdv(seat, "attackLink")) {
    actions.push(...aiEnumerateLinkAttacks(seat, singles));
  }
  if (aiAdv(seat, "flag") && !attackerFilter) {
    actions.push(...aiEnumerateFlagAttacks(seat));
  }
  return actions;
}

// 中級以上: 「攻撃するフラッグ」（∞ the Chaos ∞ 等 canAttackAsFlag）での攻撃を列挙する。
// 初級は player.field しか走査しないためフラッグ攻撃を一度も使えない（フラッグは player.flag にあり
// field の zone ではない）。フラッグ攻撃は連携できず常に単騎宣言＝source:"flag" で選択する（src/07:74 と同経路）。
function aiEnumerateFlagAttacks(seat) {
  const actions = [];
  const player = state.players[seat];
  if (!player || typeof canAttackAsFlag !== "function" || !canAttackAsFlag(player)) {
    return actions;
  }
  const flag = player.flag;
  if (!flag || flag.used) {
    return actions;
  }
  if (!canDeclareAttack({ owner: seat, zone: "flag", card: flag })) {
    return actions;
  }
  const targets = aiWithSelected({ source: "flag", owner: seat, zone: "flag", instanceId: flag.instanceId }, () =>
    computeAttackTargetCandidates(),
  );
  for (const target of targets) {
    actions.push({
      key: `flagattack:${flag.instanceId}:${target.value}`,
      // フラッグは失っても場のモンスターを失わない＝トレードのリスクが無い攻撃。同条件ならモンスター攻撃より優先する。
      score: aiScoreAttack(seat, flag, target) + 1,
      exec: async () => {
        aiClearLinkAttackers(seat);
        state.selected = { source: "flag", owner: seat, zone: "flag", instanceId: flag.instanceId };
        render();
        elements.attackTarget.value = target.value;
        await attackAction();
      },
    });
  }
  return actions;
}

// 上級のみ: 連携攻撃（2枚）を列挙する。初級は単騎しか撃たないため、単体では抜けない高防御の壁を
// 永久に処理できない弱点がある。ver2.05 の連携攻撃は「攻撃力の合計」で判定し、打撃力も合計で入る。
// 中級は二枚まで。上級は二枚でも突破できない対象に限り三枚連携を検討する。
function aiLinkAction(seat, group, target, score) {
  const first = group[0];
  return {
    key: "link:" + group.map(slot => slot.card.instanceId).join("+") + ":" + target,
    score,
    exec: async () => {
      aiSetLinkAttackers(seat, group);
      state.selected = {source:"field", owner:seat, zone:first.zone, instanceId:first.card.instanceId};
      render();
      elements.attackTarget.value = target;
      await attackAction();
    },
  };
}

function aiEnumerateLinkAttacks(seat, singles) {
  const actions = [];
  if (!Array.isArray(singles) || singles.length < 2) {
    return actions;
  }
  if (state.turnCount === 1) {
    return actions; // 先攻1ターン目は連携攻撃できない（src/09 のゲートと同じ前提）
  }
  const opponent = state.players[1 - seat];
  const advanced = aiIsAdvanced(seat);
  if (advanced) singles = singles.filter(({ card }) => !linkAttackRestricted(card));
  const itemDefense = aiOpponentItemDefense(seat);
  const blocksLink = advanced && (itemDefense > 0 || aiIsExpert(seat)) && zones.some((zone) => {
    const card = opponent.field[zone];
    return activeContinuousEffects(card).some(effect =>
      effect.op === "fighterCannotBeLinkAttacked" &&
      checkCardConditions(effect.conditions || [], 1 - seat, { card, zone }));
  });
  for (let i = 0; i < singles.length; i += 1) {
    for (let j = i + 1; j < singles.length; j += 1) {
      const a = singles[i];
      const b = singles[j];
      // 連携で「合計攻撃力なら破壊できる」相手だけを狙う（単騎で足りるなら連携する意味がない）。
      const combinedPower = (visiblePower(a.card) || 0) + (visiblePower(b.card) || 0);
      for (const target of a.targets) {
        if (!b.targets.some((t) => t.value === target.value)) continue; // 双方がこの対象を攻撃できること
        if (target.value === "fighter") {
          // 単騎で通る札があっても、もう一枚の打点を加えると勝てる場合がある。
          if (blocksLink || combinedPower < itemDefense) continue;
          const trigger = aiIsExpert(seat) && expertLinkTrigger(seat,[a,b]);
          if (itemDefense <= 0 && !trigger) continue;
          let combined;
          if (advanced) {
            const pair = [a, b].map(({ card, zone }) => ({ card, zone, owner: seat }));
            const solo = pair.map(slot => aiFighterDamage(1 - seat, [slot]));
            combined = aiFighterDamage(1 - seat, pair);
            if (solo.some(damage => damage >= opponent.life)) continue;
            if (trigger && combined > 0 && combined >= solo[0] + solo[1] && combined < opponent.life) {
              actions.push(aiLinkAction(seat,[a,b],"fighter",16 + combined));
              continue;
            }
            if (combined <= solo[0] + solo[1]) continue;
            if (combined < opponent.life && solo.some(damage => damage > 0)) continue;
          } else {
            // 中級（旧上級）は二枚とも単騎で通らない場合だけ連携する。
            if (visiblePower(a.card) >= itemDefense || visiblePower(b.card) >= itemDefense) continue;
            combined = (visibleCritical(a.card) || 0) + (visibleCritical(b.card) || 0);
          }
          const fighterScore = 9 + combined + (combined >= opponent.life ? 100 : 0);
          actions.push(aiLinkAction(seat, [a,b], "fighter", fighterScore));
          continue;
        }
        const defenderCard = opponent?.field?.[target.zone];
        if (!defenderCard || (advanced && hasKeyword(defenderCard, "cannotBeLinkAttacked"))) continue;
        const defense = visibleDefense(defenderCard) || 0;
        const soloA = (visiblePower(a.card) || 0) >= defense;
        const soloB = (visiblePower(b.card) || 0) >= defense;
        if (soloA || soloB) continue; // 単騎で割れるなら連携は打点の無駄
        if (combinedPower < defense) continue; // 連携でも割れない
        // 壁（センター）を割れると以後の攻撃が本体へ通る。単騎で処理できない盤面を動かす価値は大きい。
        let score = 7 + cardValue(defenderCard) / 10;
        if (target.zone === "center") {
          score += 4;
        }
        score -= ((visibleCritical(a.card) || 0) + (visibleCritical(b.card) || 0)) * 0.4; // 2体ぶんの打点を使う
        if (hasKeyword(defenderCard, "counterattack")) {
          score -= 1; // 反撃で1体持っていかれる可能性
        }
        actions.push(aiLinkAction(seat, [a,b], target.value, score));
      }
    }
  }
  // 三枚目を加えないと突破不能な対象だけを調べる。
  if (advanced && singles.length >= 3) {
    for (let i = 0; i < singles.length - 2; i++) {
      for (let j = i + 1; j < singles.length - 1; j++) {
        for (const last of singles.slice(j + 1)) {
          const group = [singles[i], singles[j], last];
          const powers = group.map(slot => visiblePower(slot.card));
          const total = powers.reduce((a,b) => a+b, 0);
          for (const {value} of group[0].targets) {
            if (!group.every(slot => slot.targets.some(t => t.value === value))) continue;
            const face = value === "fighter";
            const wall = opponent.field[value];
            if (face ? blocksLink : !wall || hasKeyword(wall, "cannotBeLinkAttacked")) continue;
            const defense = face ? itemDefense : visibleDefense(wall);
            if (total < defense || total - Math.min(...powers) >= defense) continue;
            const damage = face ? aiFighterDamage(1-seat, group.map(slot => ({...slot,owner:seat}))) : 0;
            const score = face ? (damage >= opponent.life ? 110 : 8 + damage) : value === "center" ? 9 : 4;
            actions.push(aiLinkAction(seat, group, value, score));
          }
        }
      }
    }
  }
  return actions;
}

// R10: 連携攻撃の参加者は記録される実操作 toggleLinkAttacker（"link" step）で組む。state.linkAttackers の
// 直代入は step 境界の外＝リプレイで再現されず、再生側は単騎攻撃になって対戦がズレていた。
// まず残っている参加者を外し（aiClearLinkAttackers）、選んだスロットを順にトグルで加える。
function aiSetLinkAttackers(seat, slots) {
  aiClearLinkAttackers(seat);
  for (const slot of slots) {
    const card = state.players[seat]?.field?.[slot.zone];
    state.selected = { source: "field", owner: seat, zone: slot.zone, instanceId: card?.instanceId };
    toggleLinkAttacker();
  }
}

// 連携攻撃の参加者を記録される実操作（toggleLinkAttacker）で全て外す。トグルで外せない残骸
// （参加者がレスト済み等で toggleLinkAttacker が早期 return する）だけは従来どおり直接クリアする
// （その残骸は getAttackDeclarationAttackers が used/不在で除外するため、再生側との差は攻撃結果に出ない）。
function aiClearLinkAttackers(seat) {
  const current = Array.isArray(state.linkAttackers) ? state.linkAttackers.slice() : [];
  for (const slot of current) {
    const card = state.players[slot.owner]?.field?.[slot.zone];
    if (slot.owner !== seat || !card) continue;
    state.selected = { source: "field", owner: slot.owner, zone: slot.zone, instanceId: card.instanceId };
    toggleLinkAttacker();
  }
  if (Array.isArray(state.linkAttackers) && state.linkAttackers.length > 0) {
    state.linkAttackers = [];
  }
}

// 状態フィンガープリント（行動が実際に何かを変えたかの判定用）。
function aiStateFingerprint() {
  const parts = [
    state.phase,
    state.turnCount,
    state.attacksThisTurn,
    state.drewThisTurn,
    state.chargedThisTurn,
    state.buddyCallDeclared || "",
    hasPendingResolution() ? 1 : 0,
    state.winner || "",
  ];
  for (const player of state.players) {
    parts.push(
      player.hand.length,
      player.gauge.length,
      player.drop.length,
      player.deck.length,
      player.life,
      player.partnerCalled ? 1 : 0,
      Object.values(player.field)
        .map((card) => (card ? `${card.instanceId}${card.used ? "r" : "s"}${card.soul?.length || 0}` : "-"))
        .join(","),
    );
  }
  return parts.join("|");
}

// state.selected / linkAttackers を一時差し替えて評価する（エンジンの finder が selected 依存のため）。
function aiWithSelected(selected, evaluate) {
  const prevSelected = state.selected;
  const prevLink = state.linkAttackers;
  state.selected = selected;
  state.linkAttackers = [];
  try {
    return evaluate();
  } finally {
    state.selected = prevSelected;
    state.linkAttackers = prevLink;
  }
}

// --------------------------------------------------------------------------
// 頭脳（差し替え可能な判断関数群。v1 はカジュアルなヒューリスティック=Q5）
// --------------------------------------------------------------------------
function aiPickBestAction(actions) {
  let best = null;
  for (const action of actions) {
    if (action.score > 0 && (!best || action.score > best.score)) {
      best = action;
    }
  }
  return best;
}

function cardValue(card) {
  if (!card) return 0;
  let value = (card.power || 0) / 1000 + (card.defense || 0) / 1000 + (card.critical || 0) * 3;
  for (const keyword of ["soulguard", "penetrate", "doubleAttack", "tripleAttack", "quadrupleAttack", "sextupleAttack", "counterattack", "move"]) {
    if (hasKeyword(card, keyword)) value += 2;
  }
  // 注: cardValue は席を持たない共通尺度（チャージで最小値を捨てる／コスト選択で最小値を差し出す／
  // 敵対選択で最大値を狙う）。ここを難易度で変えると全席・全用途に波及し、実測で勝率が落ちた
  // （『軽いほど偉い』を足したら強い大型札からゲージに捨てる自滅挙動になった）。難易度差は
  // 席を知っている判断関数（aiScoreAttack/aiScoreCall/aiChooseCounter 等）側だけに置く。
  return value;
}

// 上級の盤面評価ヘルパー ---------------------------------------------------
// effectiveSize は場外カードでも安全に呼べるが、疑似カード対策で例外を握る。
function effectiveSizeSafe(card) {
  try {
    return typeof effectiveSize === "function" ? effectiveSize(card) : card?.size || 0;
  } catch (error) {
    return card?.size || 0;
  }
}

// seat から見た相手のセンター（ここにモンスターが居る限り、原則ファイターを殴れない）。
function aiOpponentCenter(seat) {
  return state.players[1 - seat]?.field?.center || null;
}

// seat の場でまだ攻撃していないカードの打撃力合計（このターンにあと何点入るかの見積り）。
function aiRemainingCritical(seat) {
  const player = state.players[seat];
  if (!player) return 0;
  return Object.keys(player.field).reduce((sum, zone) => {
    const card = player.field[zone];
    if (!card || card.used) return sum;
    if (effectiveCardType(card) !== "monster" && !hasKeyword(card, "weapon")) {
      // アイテムは canDeclareAttack 側で判定されるので、ここではモンスターのみ数える近似。
      if (effectiveCardType(card) !== "item") return sum;
    }
    try {
      return sum + (visibleCritical(card) || 0);
    } catch (error) {
      return sum;
    }
  }, 0);
}

// このカードは「攻撃した時／攻撃している間」に仕事をするか（自身・ソウル・継承まで見る）。
// これが真なら、相手を破壊できない攻撃でも撃つ価値がある（ダンジョンW等の攻撃誘発デッキ）。
const AI_ATTACK_TRIGGER_EVENTS = ["attack", "allyAttack", "attacked", "fighterAttacked", "allyLinkAttack", "battleEnd"];
function aiHasAttackTrigger(card) {
  if (!card) return false;
  try {
    if (typeof cardHasTriggeredListener === "function") {
      return AI_ATTACK_TRIGGER_EVENTS.some((event) => cardHasTriggeredListener(card, event));
    }
  } catch (error) {
    /* 疑似カードは下のフォールバックで見る */
  }
  return (card.abilities || []).some(
    (ability) => ability?.kind === "triggered" && AI_ATTACK_TRIGGER_EVENTS.includes(ability.event),
  );
}

// このターン、相手を削り切れる見込みがあるか（センターが空いている＝本体を殴れる前提）。
function aiCanLethalThisTurn(seat) {
  const opponent = state.players[1 - seat];
  if (!opponent) return false;
  return aiRemainingCritical(seat) >= opponent.life;
}

// 上級は場と手札を合わせて考える。装備の重複や出せない大型から交換する。
// チャージ後に選べる通常コールを数え、唯一の展開札をゲージに置かない。
// 山札上のカードは仮定せず、現状のゲージで既に出せるならチャージ見送りも可。
function expertOnlyCall(seat) {
  const p=state.players[seat];
  if (fieldZones.some(z=>p.field[z]) || p.field.item || state.phase!=="charge") return null;
  let only=null;
  for (const card of p.hand) {
    if (card.type!=="monster" || card.cannotCallNormally || card.callStack ||
        effectiveSizeSafe(card)>fieldSizeLimit(p) || !aiCallDeclarable(seat,card)) continue;
    const cost=cardCostSteps(p,card,"call");
    const steps=cost.exists ? cost.steps : legacyCostToSteps(p,card,"call");
    if (steps.some(c=>!["payGauge","payLife","putTopDeckToSoul"].includes(c.op)) ||
        steps.some(c=>c.op==="payLife" && c.amount>=p.life)) continue;
    const gauge=expertGaugeCost(steps);
    if (gauge>p.gauge.length+Number(p.hand.length>1)) continue;
    if (only) return null;
    only={card,gauge};
  }
  return only;
}

function aiPlanCharge(player) {
  const hand = player.hand;
  const gauge = player.gauge.length;
  const hasWeapon = Boolean(player.field.item);
  const shields = hand.filter(aiAbilityNullifiesAttack);
  const free = fieldSizeLimit(player) - getFieldSize(player);
  function keep(card) {
    if (shields.includes(card)) return shields.length === 1 ? 50 : 5;
    if (card.type === "item") {
      if (!card.canEquipAsExtraItem && !card.allowExtraItemEquip && hand.some(other =>
          other.type === "item" && other !== card && cardValue(other) >= cardValue(card))) return 1;
      if (hasWeapon && !card.canEquipAsExtraItem && !card.allowExtraItemEquip &&
          cardValue(card) <= cardValue(player.field.item)) return -1;
      return 9 + (card.critical || 0);
    }
    if (card.type === "monster") {
      const size = aiIsExpert(seat) ? effectiveSizeSafe(card) * 3 / Math.max(3,fieldSizeLimit(player)) : effectiveSizeSafe(card);
      const extra = hasKeyword(card, "doubleAttack") || hasKeyword(card, "soulguard") ||
        aiCardUsesOps(card, ["destroy", "draw", "destroySelected"]) ? 5 : 0;
      return 3 + cardValue(card) / 4 - size + extra + (effectiveSizeSafe(card) > free ? -3 : 0);
    }
    if (card.type === "impact") return gauge >= 3 && !player.field.center ? 6 : 1;
    if (aiCardUsesOps(card, ["putTopDeckToGauge"]) && gauge < 2) return 5;
    if (aiCardUsesOps(card, ["preventNextDamage","reduceNextDamage","preventAllDamageThisTurn"])) return 8;
    if (aiCardUsesOps(card, ["draw","destroy","destroySelected","searchDeckToHand","returnToHand","modifyStats"])) return 7;
    return 2;
  }
  const seat = aiSeatOfPlayer(player);
  if (aiIsExpert(seat) && player.deck.length<=1) return null;
  const setup = aiIsExpert(seat) && expertSetupPlan(seat);
  if (setup) {
    const spare = hand.filter(c => c !== setup.card && c !== setup.partner && !shields.includes(c) && !expertFinisher(seat,c));
    if (spare.length) {
      const cost = c => keep(c) + expertKeep(seat,c);
      return spare.sort((a,b) => cost(a)-cost(b))[0];
    }
    // 残りが素材と最後の防御札だけなら、今のチャージは見送る。
    return null;
  }
  const only=aiIsExpert(seat) && expertOnlyCall(seat);
  if (aiIsExpert(seat) && gauge < 4) {
    // 盾・装備・着任は残し、余剰札をチャージ＆ドローで入れ替える。
    const cycle = hand.filter(c => c!==only?.card && !shields.includes(c) && c.type !== "item" && !c.keywords?.includes("set") &&
      !c.keywords?.includes("arrival") && !expertFinisher(seat,c)).map(card => ({
        card, value:cardValue(card) + 2 * expertKeep(seat,card) + (card.type === "impact" && gauge >= 3 ? 12 : 0)
      })).sort((a,b) => a.value-b.value);
    if (cycle.length && (gauge < 3 || cycle[0].value < 10)) return cycle[0].card;
  }
  const ranked = hand.map(card => {
    let value = card===only?.card ? 60 : keep(card);
    if (aiIsExpert(seat)) value += expertFinisher(seat,card) ? 50 : expertKeep(seat,card);
    return {card, value};
  }).sort((a,b) => a.value - b.value);
  if (ranked[0].value >= 50 || (ranked[0].value >= 4 && gauge >= 3) || (gauge >= 2 && hand.length <= 2 && ranked[0].value > 2)) return null;
  return ranked[0].card;
}

function aiPickChargeCard(player) {
  if (!player.hand.length) return null;
  if (aiAdv(aiSeatOfPlayer(player), "charge")) {
    if (aiIsAdvanced(aiSeatOfPlayer(player))) return aiPlanCharge(player);
    // 上級: ゲージは行動力。枯渇（0〜1）なら手札が薄くても必ず作り、十分（5以上）なら手札を温存する。
    const gauge = player.gauge.length;
    const hand = player.hand.length;
    if (gauge >= 5 && hand <= 5) return null; // 十分あるので手札を残す
    if (gauge >= 3 && hand <= 3) return null; // 手札が薄いので温存（初級と同じ判断を包含）
    return [...player.hand].sort(
      (a, b) => cardValue(a) - cardValue(b) || effectiveSizeSafe(b) - effectiveSizeSafe(a),
    )[0];
  }
  if (player.hand.length <= 3 && player.gauge.length >= 3) return null; // 手札温存（ゲージ十分）
  return [...player.hand].sort((a, b) => cardValue(a) - cardValue(b))[0];
}

function aiScoreCall(seat, card, zone, options) {
  const player = state.players[seat];
  if (!options.stack) {
    // 初級は印字サイズで判定（従来どおり）。上級は「場に出た後の実効サイズ」で判定する。
    // 『君の場に元々のサイズ３の《竜王番長》がいるなら、このカードのサイズを１減らす』型（96枚）は
    // 印字サイズだと枠に入らず、初級は一生コールしない。エンジン側（enforceSizeLimit→getFieldSize）は
    // 実効サイズで数えるので、実際には合法かつ何も落ちない。
    const overflow = aiAdv(seat, "size")
      ? aiCallWouldOverflow(player, card, zone)
      : !canAddSize(player, card);
    if (aiIsExpert(seat) && expertSingleSacrifice(card)) {
      if (!expertCallCostChoices(player,card).length) return -1;
    } else if (overflow) {
      return -1; // サイズ超過コールは選ばない（ルール処理での即ドロップを避ける）
    }
  }
  let score = 5 + cardValue(card) / 10;
  if (zone === "center" && !player.field.center) {
    score += 3; // センター防御優先
  }
  if (options.buddy) {
    score += 2; // ライフ+1 のぶんバディコールを優先
  }
  if (options.stack) {
    if (aiIsExpert(seat) && expertStackLifeCost(seat,player.field[zone])>=player.life) return -1;
    score = 4 + cardValue(card) / 10;
  }
  if (aiAdv(seat, "call")) {
    if (aiIsAdvanced(seat) && !options.stack) {
      // 武器を振れる左右を先に埋める。最後の一枠で武器を止めるくらいなら次ターンへ残す。
      const weapon = player.field.item;
      const critical = visibleCritical(card) || 0;
      const size = effectiveSizeSafe(card);
      if (zone === "center" && !player.field.center && weapon &&
          visibleCritical(weapon) >= 2 && !hasKeyword(weapon, "canAttackWithCenter")) {
        const hasShield = player.hand.some(aiAbilityNullifiesAttack);
        const preferWeapon = visiblePower(weapon) >= 4000 || player.life >= 8;
        const durable = visibleDefense(card) >= 6000 || hasKeyword(card, "soulguard");
        if (hasShield || (preferWeapon && player.life > 3 && !durable)) return 0;
      }
      // カオス等の特殊なサイズ上限では、通常のサイズ3を基準とした減点を正規化。
      const relativeSize = aiIsExpert(seat) ? size * 3 / Math.max(3,fieldSizeLimit(player)) : size;
      score += critical * 2 - relativeSize * 2;
      if (hasKeyword(card,"lifeLink")) score -= 2;
      if (hasKeyword(card,"move") && zone !== "center") score += 3;
      if (zone === "center") score += Math.min(9, visibleDefense(card) / 900);
      if (hasKeyword(card, "soulguard")) score += 4;
      if (hasKeyword(card, "doubleAttack")) score += 8;
      if (hasKeyword(card, "penetrate")) score += 3;
      if (aiCardUsesOps(card, ["destroy", "destroySelected", "draw"])) score += 3;
    }
    // 上級: センターは「相手の本体攻撃を止める壁」。空いている＝直接殴られる状態なので、
    // ライフが減っているほど、また相手の打点が高いほど、埋める価値が跳ね上がる。
    if (zone === "center" && !player.field.center) {
      const incoming = aiRemainingCritical(1 - seat); // 相手が今出せる打点の目安
      const life = player.life || 0;
      score += Math.min(6, incoming); // 受ける可能性のある打点ぶん
      if (life <= 4) score += 4; // 低ライフでは壁が最優先
      if (incoming >= life) score += 20; // 空けたままだと負ける＝必ず埋める
      // 硬い（防御力が高い）モンスターほど壁として優秀。
      try {
        score += Math.min(4, (visibleDefense(card) || 0) / 2000);
      } catch (error) {
        /* 疑似カードは無視 */
      }
    }
    // 攻めに転じられる盤面なら、打点の高いモンスターを前に出す価値が上がる。
    try {
      if (!aiOpponentCenter(seat)) {
        score += Math.min(3, (visibleCritical(card) || 0));
      }
    } catch (error) {
      /* 無視 */
    }
  }
  return score;
}

// 「このカードを zone に置いたら、場のサイズ合計は上限を超えるか」をエンジンの実効サイズで見積もる。
// 印字サイズではなく effectiveSize（継続 modifyStats の size 減少・conditionalSize 込み）で数えるため、
// 『…なら、場のこのカードのサイズを◯減らす』型のカードを正しくコール候補にできる。
// 盤面を一時的に差し替えて getFieldSize を読むだけの同期評価で、必ず元に戻す（誘発も描画も走らない）。
function aiCallWouldOverflow(player, card, zone) {
  if (!player || !card) return false;
  let slot = zone && Object.prototype.hasOwnProperty.call(player.field || {}, zone) ? zone : null;
  if (!slot) {
    slot = fieldZones.find((z) => !player.field[z]) || fieldZones[0];
  }
  if (!slot) return !canAddSize(player, card);
  const previous = player.field[slot];
  player.field[slot] = card;
  try {
    return getFieldSize(player) > fieldSizeLimit(player);
  } catch (error) {
    return !canAddSize(player, card); // 何かあれば従来判定にフォールバック
  } finally {
    player.field[slot] = previous;
  }
}

function aiScoreEquip(seat, card) {
  if (!aiAdv(seat, "equip")) {
    return 6 + cardValue(card) / 10;
  }
  // 上級: アイテムは「毎ターン本体を殴れる打点」と「防御の壁」の二役。何を装備するかで価値が大きく違う。
  const player = state.players[seat];
  const stat = (fn, card2, fallback) => {
    try {
      return typeof fn === "function" ? fn(card2) || 0 : fallback;
    } catch (error) {
      return fallback;
    }
  };
  const critical = stat(typeof visibleCritical === "function" ? visibleCritical : null, card, card.critical || 0);
  const defense = stat(typeof visibleDefense === "function" ? visibleDefense : null, card, card.defense || 0);
  let score = 6 + critical * 1.5 + defense / 3000;
  // 追加装備枠を開ける/使えるアイテム（降魔王剣 レヴァンティン等）は盤面の総打点を伸ばすので高評価。
  if (card.allowExtraItemEquip || card.canEquipAsExtraItem) {
    score += 3;
  }
  // 既に装備中なら「置き換え」になる。主枠のアイテムより弱いなら装備しない（今のアイテムを失う）。
  // 追加枠に並存できるアイテムは置き換えにならないので減点しない。
  const current = player?.field?.item;
  if (aiIsExpert(seat) && card.type === "item" && canEquipAsExtraItem(player,card)) return score + 4;
  if (current && !card.allowExtraItemEquip && !card.canEquipAsExtraItem) {
    const currentCritical = stat(typeof visibleCritical === "function" ? visibleCritical : null, current, current.critical || 0);
    const currentDefense = stat(typeof visibleDefense === "function" ? visibleDefense : null, current, current.defense || 0);
    const gain = critical * 1.5 + defense / 3000 - (currentCritical * 1.5 + currentDefense / 3000);
    if (gain <= 0) {
      return 0; // 弱いアイテムへの持ち替えはしない
    }
    score = 6 + gain;
  }
  // 低ライフでは防御アイテムの価値が上がる（本体への攻撃を肩代わりする）。
  if ((player?.life || 0) <= 4 && defense > 0) {
    score += 2;
  }
  if (aiIsAdvanced(seat) && !current && critical > 0) score += 50;
  return score;
}

// MR15-2『着任』の評価。着任したカードはアイテムとして場に出る（currentType="item"）ので、
// 損得の見方は装備と同じ＝aiScoreEquip に委ねる。そのうえで着任固有の事情を足す:
//  ・元がモンスターなので打点/防御が大きく、アイテムとしては破格（初級の一律6点だと弱すぎる）
//  ・『着任』は既存のアイテムを押しのける（arriveCard が field.item を捨てる）ので、持ち替え損得は
//    aiScoreEquip の置き換え判定がそのまま効く
function aiScoreArrival(seat, card) {
  const base = aiScoreEquip(seat, card);
  if (base <= 0) {
    return base; // 今より弱いものへの置き換えはしない（装備と同基準）
  }
  if (!aiAdv(seat, "equip")) {
    return base + 1; // 初級でも「テーマの主役が一切出ない」は避ける（装備よりわずかに優先）
  }
  let score = base + 2; // 着任は1枚でアイテム枠を強力に埋める＝同点なら通常装備より優先
  try {
    // ソウルガード持ちは場持ちが良い（サツキ系）。盤面維持の価値を上乗せ。
    if (typeof hasKeyword === "function" && hasKeyword(card, "soulguard")) {
      score += 1;
    }
  } catch (error) {
    /* 無視 */
  }
  return score;
}

function aiScoreHandUse(seat, card, ability) {
  if (card.type === "impact") return 0; // 必殺技はファイナルフェイズ（aiFinalStep）で
  if (aiIsAdvanced(seat) && card.type === "spell" && aiCardUsesOps(card, ["draw"]) &&
      !aiCardUsesOps(card, ["discardAllHand"])) return 20;
  if (aiIsAdvanced(seat) && card.type === "spell" && ability?.target?.type === "fieldCard" &&
      aiCardUsesOps(card, ["destroy","returnToHand"])) {
    const targets = aiWithSelected({source:"hand", owner:seat, instanceId:card.instanceId},
      () => effectTargetCandidates(card));
    if (!targets.some(target => target.owner !== seat)) return 0;
    return 14;
  }
  if (card.type === "spell") return 2;
  return 3; // 搭乗/変身など手札起動
}

// 能力が「何をするか」を粗く点数化する（上級の起動能力評価）。DSLの op を再帰的に走査して、
// 除去/打点/リソースの各カテゴリに加点する。未知の op は 0 点＝評価対象外（安全側）。
const AI_ABILITY_OP_VALUE = {
  destroy: 4, destroyAll: 6, destroySelected: 4, // 除去は最も直接的
  dealDamage: 3, damageOpponent: 3,
  returnToHand: 3, returnAllToHand: 4, returnPendingTargetToHand: 3,
  putTargetToGauge: 2, moveFieldCardToSoul: 2,
  draw: 2, gainLife: 1.5, putTopDeckToGauge: 1, moveTopDeckToGauge: 1,
  searchDeckToHand: 2, moveMatchingDropToHand: 2,
  standTarget: 2, standSelf: 2, standAll: 3, // スタンド＝追加攻撃
  modifyStats: 1, grantKeyword: 1,
  callSelected: 3, callSelectedToEmptyZones: 3, callSelfFromDrop: 3, // 盤面展開
  restTarget: 1.5, restOwnMonster: 0,
};
function aiAbilityPayoff(ability) {
  let total = 0;
  const walk = (node, depth) => {
    if (depth > 6 || !node) return;
    if (Array.isArray(node)) {
      node.forEach((n) => walk(n, depth + 1));
      return;
    }
    if (typeof node !== "object") return;
    if (node.op && Object.prototype.hasOwnProperty.call(AI_ABILITY_OP_VALUE, node.op)) {
      total += AI_ABILITY_OP_VALUE[node.op];
    }
    for (const key of ["effects", "script", "then", "else", "options"]) {
      if (node[key]) walk(node[key], depth + 1);
    }
  };
  walk({ effects: ability?.effects, script: ability?.script }, 0);
  return total;
}

function aiScoreFieldAbility(seat, card, abilities) {
  if (aiAdv(seat, "ability")) {
    // 上級: 起動能力は基本的に得だが、ゲージが枯渇している時にゲージコストを払うと展開が止まる。
    // 無償の能力は積極的に、ゲージを食う能力はゲージに余裕がある時だけ優先度を上げる。
    const list = Array.isArray(abilities) ? abilities : [abilities].filter(Boolean);
    const usesGauge = list.some((ability) =>
      (ability?.cost || []).some((step) => step?.op === "payGauge" && (step.amount || 0) > 0),
    );
    const usesLife = list.some((ability) =>
      (ability?.cost || []).some((step) => step?.op === "payLife" && (step.amount || 0) > 0),
    );
    const player = state.players[seat];
    // 「何をする能力か」で評価する（除去・打点・展開は高く、スタッツ微調整は低く）。
    const payoff = list.reduce((max, ability) => Math.max(max, aiAbilityPayoff(ability)), 0);
    let score = 2.5 + payoff; // コール(5)と比較できるスケール
    if (usesGauge && (player?.gauge?.length || 0) <= 2) score -= 2;
    if (usesLife && (player?.life || 0) <= 4) score -= 3; // 低ライフでライフを払わない
    return score;
  }
  return 1;
}

function aiScoreDropAbility(seat, card) {
  if (aiAdv(seat, "ability")) {
    return 2; // ドロップからの起動は基本的に得（資源を追加で使わない前提の近似）
  }
  return 1;
}

// MR19-2: 相手が装備している「防御力を持つアイテム」の防御力（複数装備なら最大値）。
// ver2.05:「防御力を持つアイテムを装備している時、その防御力未満の攻撃力の攻撃はダメージを与えられません」。
// エンジンの getPendingBattleTargetInfo(src/11) と同じ「全アイテム枠から防御力最大」の規約で読む。
function aiOpponentItemDefense(seat) {
  const opponent = state.players[1 - seat];
  let best = 0;
  try {
    for (const zone of itemZones) {
      const item = opponent?.field?.[zone];
      if (typeof isDefenseItem === "function" ? isDefenseItem(item) : item && visibleDefense(item) > 0) {
        best = Math.max(best, visibleDefense(item) || 0);
      }
    }
  } catch (error) {
    return 0; // 読めない局面では従来どおり（防御アイテム無し扱い）
  }
  return best;
}

// 本体への攻撃で、防御装備と打点上限を適用した後の見込み。任意の軽減・対抗は含めない。
function aiFighterDamage(defender, attackers, pending = { defender, targetType: "fighter" }) {
  const armor = getPendingBattleTargetInfo(pending);
  const power = attackers.reduce((sum, slot) => sum + visiblePower(slot.card), 0);
  if (armor && power < visibleDefense(armor.card)) return 0;
  const critical = attackers.reduce((sum, slot) => sum + visibleCritical(slot.card), 0);
  const resist = applicableAttackResistances(attackers).filter(e => e.effects?.includes("reduce"));
  return applyAttackDamageReceivedCaps(pending, attackers, critical, resist);
}

// 公開された場の単騎追撃。超上級は現在の攻撃で消費する1回を引いて再スタンド分も数える。
function aiFollowUpDamage(seat, spent, evaluatingSeat=seat) {
  if (state.turnCount === 1 || (state.pendingAttack?.phase || state.phase) !== "attack") return 0;
  const player = state.players[seat];
  let total = 0;
  for (const zone of [...Object.keys(player.field), "flag"]) {
    const card = zone === "flag" ? player.flag : player.field[zone];
    if (!card || (aiIsExpert(evaluatingSeat) && isFaceHiddenCard(card))) continue;
    const current = spent.includes(card);
    if (card.used && !current) continue;
    const swings = (aiIsExpert(evaluatingSeat) ? expertRemainingStrikes(card) : 1) - Number(current);
    if (swings<=0) continue;
    if (!["monster","item","flag"].includes(effectiveCardType(card))) continue;
    const slot = { owner: seat, zone, card };
    if (canDeclareAttack(slot) && canAttackTargetValue(slot, "fighter")) {
      total += swings * aiFighterDamage(1 - seat, [slot]);
    }
  }
  return total;
}

function aiScoreAttack(seat, card, target) {
  const opponent = state.players[1 - seat];
  if (target.value === "fighter") {
    let score = 8 + visibleCritical(card);
    // MR19-2: 防御力アイテムの壁。攻撃力が防御力未満だと本体へ1点も通らない＝完全な空振り。
    // 以前はここを見ておらず、防御力6000のアイテム相手に攻撃力4000のモンスターで殴り続けていた
    //（ユーザー報告）。上級は空振りを選ばない。初級は従来どおり（既存挙動不変）。
    const itemDefense = aiOpponentItemDefense(seat);
    if (itemDefense > 0 && visiblePower(card) < itemDefense) {
      if (aiAdv(seat, "attackFutile") && !aiHasAttackTrigger(card)) {
        return 0; // 『攻撃した時』誘発を持つならその仕事のために撃つ（壁抜き不能でも価値がある）
      }
      score -= 6; // 初級・誘発持ちでも「通らない攻撃」は後回しにする
    }
    const dealt = aiIsAdvanced(seat) && aiAdv(seat, "attackLethal")
      ? aiFighterDamage(1 - seat, [{owner:seat, zone:findFieldCardSlot(card)?.zone || "flag", card}])
      : visibleCritical(card);
    if (opponent.life <= dealt) {
      score += 100; // 致死チェック: この一撃で決まるなら最優先（Q5）
    }
    return score;
  }
  const defenderCard = opponent?.field?.[target.zone];
  if (!defenderCard) return 1;
  const destroys = visiblePower(card) >= visibleDefense(defenderCard);
  let score = destroys ? 7 + cardValue(defenderCard) / 10 : 0.4; // 破壊できない攻撃はほぼ無価値
  if (hasKeyword(defenderCard, "counterattack") && visiblePower(defenderCard) >= visibleDefense(card)) {
    score -= cardValue(card) / 2; // 反撃で討ち死にするトレードは減点
  }
  if (destroys && hasKeyword(card, "penetrate")) {
    score += visibleCritical(card); // 貫通ダメージぶん加点
  }
  if (aiAdv(seat, "attack")) {
    // 上級: センター処理を「本体を殴るための前提」として評価する。
    // ver2.05 では相手センターにモンスターが居る限り原則ファイターを攻撃できないので、
    // センター破壊は単なるトレードではなく「この後の全打点を通す鍵」になる。
    if (target.zone === "center" && destroys) {
      const opened = aiIsAdvanced(seat)
        ? aiFollowUpDamage(seat, [card]) + (hasKeyword(card, "penetrate") ? visibleCritical(card) : 0)
        : aiRemainingCritical(seat) - (visibleCritical(card) || 0);
      score += 4; // センターをどかす価値
      if (opened >= (opponent?.life || 0) && aiAdv(seat, "attackLethal")) {
        score += 100; // センターを割れば残りの攻撃で削り切れる＝実質リーサル。最優先。
      } else {
        score += Math.min(opened, 6); // 通せる打点ぶん加点
      }
      // 誰で壁を割るか: 壁に使った打点は本体に入らない＝高打点を壁にぶつけるのは損。
      // 同じ「壁を割れる」候補の中では打撃力の低い攻撃者を優先する（打点温存）。
      if (aiAdv(seat, "attackWallPick")) {
        score -= (visibleCritical(card) || 0) * 0.8;
      }
    }
    // 破壊できない攻撃は「レストするだけで何も起きない」ので実行しない（初級は 0.4 で撃ってしまう）。
    // 反撃持ちに突っ込めば一方的に失うのでなおさら。score<=0 は aiPickBestAction が採らない。
    if (!destroys) {
      // 破壊できない攻撃を撃たない。ただし『攻撃した時』誘発を持つカードは、破壊できなくても
      // 攻撃自体に価値があるので撃つ（ダンジョンW等の攻撃誘発デッキで損をしないため）。
      if (aiAdv(seat, "attackFutile") && !aiHasAttackTrigger(card)) {
        return 0;
      }
    }
    if (aiIsAdvanced(seat) && destroys && target.zone !== "center" &&
        opponent.life > aiFollowUpDamage(seat, []) && opponent.life > 3) {
      score += 6 + (visibleCritical(defenderCard) || 0) - (visibleCritical(card) || 0);
    }
    // 価値の高い相手を優先的に処理（cardValue の差分で重み付け）。
    score += Math.max(0, cardValue(defenderCard) - cardValue(card)) / 5;
  }
  return score;
}

// pending への対抗判断（Q5: 明白な対抗のみ）。
// 自分が防御側の攻撃に対し、致死/大打点 or 主力破壊なら nullifyAttack 系シールドを切る。
// 破壊・バウンスで攻撃者を除くか、防御上昇で味方を残せる場合は盾を温存。
function aiBattleTrick(counters, seat, pending) {
  const attackers = getPendingAttackers();
  const power = attackers.reduce((n,a) => n + visiblePower(a.card), 0);
  const defender = getPendingBattleTargetInfo(pending)?.card;
  if (defender && visibleDefense(defender) > power) return null;
  for (const counter of counters) {
    if (counter.type !== "hand" || !counter.card.instanceId) continue;
    const card = counter.card;
    const ability = aiWithSelected({source:"hand",owner:seat,instanceId:card.instanceId},
      () => findUsableHandAbility(card, {counterOnly:true}));
    if (pending.targetType === "fighter" && aiFighterDamage(seat, attackers, pending) >= 2 &&
        ability?.effects?.some(effect => ["preventNextDamage", "reduceNextDamage", "preventAllDamageThisTurn"].includes(effect.op))) return counter;
    if (aiIsExpert(seat)) {
      const targets = expertRemovalTargets(seat,card,ability);
      if (targets?.some(t => attackers.some(a => a.card === t.card))) return counter;
    }
    if (!ability?.target) continue;
    const targets = targetCandidatesFromSpecForOwner(ability.target, seat, {card,ability});
    for (const effect of ability.effects || []) {
      if (effect.target !== "$target") continue;
      if (effect.op === "modifyStats" && defender && power < visibleDefense(defender) + (effect.defense || 0) &&
          targets.some(t => t.card === defender)) return counter;
      if (["destroy","returnToHand"].includes(effect.op) &&
          targets.some(t => t.owner !== seat && attackers.some(a => a.card === t.card))) return counter;
    }
  }
  return null;
}

// 「1回目のバトル終了時」には既に当該攻撃のダメージを受ける。ライフ支払い後も
// 生存し、後続を止める方が盾1枚より有利な場合にだけフェイズを終える。
function expertEndAttack(counters,seat,pending) {
  if (pending.winOnFighterDamage || pending.phase==="final" || state.turnCount===1) return null;
  const p=state.players[seat];
  for (const counter of counters) {
    const {card}=counter;
    if (counter.type!=="hand" || !card.instanceId || !aiCardUsesOps(card,["endAttackPhase"])) continue;
    const a=aiWithSelected({source:"hand",owner:seat,instanceId:card.instanceId},
      ()=>findUsableHandAbility(card,{counterOnly:true}));
    if (!a?.effects?.some(e=>e.op==="endAttackPhase") || !aiCanPayAbilityCost(p,card,a)) continue;
    const attackers=getPendingAttackers();
    const cost=adjustedAbilityCostSteps(p,card,a).reduce((v,s)=>v+(s.op==="payLife" ? s.amount : 0),0);
    let damage=0;
    if (pending.targetType==="fighter") damage=aiFighterDamage(seat,attackers,pending);
    else if (p.field.center) {
      const center=p.field.center;
      if (pending.targetZone!=="center" || canUseSoulguard(center) ||
          attackers.reduce((v,x)=>v+visiblePower(x.card),0)<visibleDefense(center)) continue;
      damage=attackers.reduce((v,x)=>v+(hasKeyword(x.card,"penetrate") ? visibleCritical(x.card) : 0),0);
    }
    if (damage+cost>=p.life) continue;
    const after=aiFollowUpDamage(1-seat,attackers.map(x=>x.card),seat);
    const shield=counters.some(x=>x.type==="hand" && aiAbilityNullifiesAttack(x.card));
    if (after>cost && (!shield || after>cost+damage) && (after+damage>=p.life || after>=cost+2)) return counter;
  }
  return null;
}

function aiChooseCounter(counters, seat) {
  if (state.pendingAction && aiIsExpert(seat) && aiAdv(seat,"counter")) {
    return expertActionCounter(counters,seat,state.pendingAction);
  }
  const pending = state.pendingAttack;
  if (!pending || pending.defender !== seat) {
    return null; // 行動(pendingAction)への対抗は v1 では見送り
  }
  if (aiIsAdvanced(seat) && aiAdv(seat, "counter") && !state.pendingAction) {
    const end=aiIsExpert(seat) && expertEndAttack(counters,seat,pending);
    if (end) return end;
    const trick = aiBattleTrick(counters, seat, pending);
    if (trick) return trick;
    if (aiIsExpert(seat)) {
      // 攻撃中のカードは既にレスト。まだ攻撃していない後続だけを数える。
      const current = getPendingAttackers();
      const spent = current.map(a => a.card);
      const remaining = fieldZones.map(z => state.players[1-seat].field[z]).filter(c => c && !c.used && !spent.includes(c));
      const lethal = pending.targetType === "fighter" && (pending.winOnFighterDamage ||
        aiFighterDamage(seat,current,pending) >= state.players[seat].life);
      if (!lethal && remaining.length) {
        for (const counter of counters) {
          if (counter.type !== "field" || !counter.card.abilities?.some(expertMassRest)) continue;
          const {card,zone} = counter;
          const ability = aiWithSelected({source:"field",owner:seat,zone,instanceId:card.instanceId}, () =>
            findUsableFieldAbilities(card,seat).find(a => isCounterAbility(a) && expertMassRest(a)));
          if (!ability || !aiCanPayAbilityCost(state.players[seat],card,ability)) continue;
          const filter = ability.script.find(s => s.op === "selectCards").filter || {};
          const targets = remaining.filter(c => matchesCardFilter(c,filter));
          const damage = targets.reduce((n,c) => n + visibleCritical(c),0);
          if (targets.length >= 2 || damage >= 3 || damage >= state.players[seat].life ||
              (damage > 0 && state.players[seat].hand.some(c => expertDiscardReward(seat,c)))) {
            return {...counter,expertAbility:ability};
          }
        }
      }
    }
    if (aiIsExpert(seat) && pending.targetType === "fighter") {
      const damage = aiFighterDamage(seat,getPendingAttackers(),pending);
      if (damage >= 3 || damage >= state.players[seat].life) {
        for (const counter of counters) {
          if (counter.type !== "field") continue;
          const {card,zone} = counter;
          const ability = aiWithSelected({source:"field",owner:seat,zone,instanceId:card.instanceId}, () =>
            findUsableFieldAbilities(card,seat).find(expertGuardBranch));
          if (ability && aiCanPayAbilityCost(state.players[seat],card,ability)) {
            return {...counter,expertAbility:ability};
          }
        }
      }
    }
  }
  const shields = counters.filter((counter) => counter.type === "hand" && aiAbilityNullifiesAttack(counter.card));
  if (!shields.length) {
    return null;
  }
  const advanced = aiIsAdvanced(seat) && aiAdv(seat, "counter");
  const attackers = advanced ? getPendingAttackers() : (pending.attackers || []);
  const attackerCards = attackers.map(slot => advanced ? slot.card :
    state.players[slot.owner]?.field?.[slot.zone]).filter(Boolean);
  const power = attackerCards.reduce((sum, attacker) => sum + visiblePower(attacker), 0);
  if (pending.targetType === "fighter") {
    const damage = advanced ? aiFighterDamage(seat, attackers, pending)
      : attackerCards.reduce((sum, attacker) => sum + visibleCritical(attacker), 0);
    if (advanced && damage <= 0) return null;
    if (advanced && damage > 0 && (pending.winOnFighterDamage || damage >= 3 || shields.length > 1)) return shields[0];
    const life = state.players[seat].life;
    if (damage >= life || (life <= 5 && damage >= 3)) {
      return shields[0]; // 致死 or 危険域の大打点はシールド
    }
    if (aiAdv(seat, "counter")) {
      // 上級: 「このターン中に受けうる総打点」で判断する。今の1発では死ななくても、
      // 相手にまだ攻撃者が残っていて合計が致死なら、ここで止めないと負ける。
      const stillComing = advanced ? aiFollowUpDamage(1 - seat, attackerCards, seat) : aiRemainingCritical(1 - seat); // 未行動の攻撃者ぶん
      if (damage + stillComing >= life) {
        return shields[0];
      }
      // ライフに余裕があるうちは温存（チップダメージでシールドを使い切らない）。
      if (life > 8 && damage <= 2) {
        return null;
      }
      if (damage >= Math.ceil(life / 2)) {
        return shields[0]; // 一撃でライフの半分以上は看過しない
      }
    }
    return null;
  }
  const targetCard = advanced ? pendingAttackTargetCard(pending) : state.players[pending.targetOwner]?.field?.[pending.targetZone];
  if (targetCard && power >= visibleDefense(targetCard) && cardValue(targetCard) >= 8) {
    return shields[0]; // 主力が破壊される攻撃はシールド
  }
  if (aiAdv(seat, "counter") && targetCard && power >= visibleDefense(targetCard)) {
    // 左右の味方は本体への攻撃を遮らない。センター破壊時の貫通も加味する。
    if (pending.targetZone === "center") {
      if (!advanced) {
        const other = fieldZones.some(zone => zone !== "center" && state.players[seat].field[zone]);
        return !other && aiRemainingCritical(1 - seat) >= state.players[seat].life ? shields[0] : null;
      }
      const pierce = attackerCards.reduce((sum, card) =>
        sum + (hasKeyword(card, "penetrate") ? visibleCritical(card) : 0), 0);
      if (pierce + aiFollowUpDamage(1 - seat, attackerCards, seat) >= state.players[seat].life) {
        return shields[0];
      }
    }
  }
  return null;
}

// 対抗窓改修: 誘発/ライフリンクの対抗窓での判断。既定はパス（「このターンはパス」は使わない）。
// ライフリンクで自分が敗北する（即死／ダメージ≧ライフ）局面だけ、それを止められる【対抗】を使う。
const AI_LIFE_SAVER_OPS = ["gainLife", "preventNextDamage", "reduceNextDamage", "preventAllDamageThisTurn", "setLifeZeroSafeguard"];
const AI_LIFELINK_CANCEL_OPS = ["cancelRecentLifeLink", "cancelLifeLink", "cancelCallOpportunityLifeLink"];
function aiCardUsesOps(card, ops) {
  const text = JSON.stringify([card?.abilities || [], card?.soulAbilities || []]);
  return ops.some((op) => text.includes(`"op":"${op}"`));
}

function aiChooseCounterWindowAnswer(normalized, options) {
  const info = options.counterWindowInfo || {};
  const seat = info.responder;
  const pass = normalized.find((entry) => entry.counterWindowAnswer === "pass") || normalized[0];
  if (aiSession.counterWindowPolicy === "eager") {
    // 検証用（フザー/テスト専用・既定 "default"）: 窓で使える対抗を必ず使い、窓の実行経路を叩く。
    return normalized.find((entry) => entry.counterWindowAnswer === "use") || pass;
  }
  if (info.kind !== "lifeLink" || info.damagedSeat !== seat || !state.players?.[seat]) {
    return pass;
  }
  const life = state.players[seat].life;
  const lethal = Boolean(info.instantDefeat) || (info.damage || 0) >= life;
  if (!lethal) {
    return pass;
  }
  const ops = info.instantDefeat ? AI_LIFELINK_CANCEL_OPS : [...AI_LIFELINK_CANCEL_OPS, ...AI_LIFE_SAVER_OPS];
  const saver = normalized.find(
    (entry) => entry.counterWindowAnswer === "use" && aiCardUsesOps(entry.option?.card || entry.card, ops),
  );
  return saver || pass;
}

function aiAbilityNullifiesAttack(card) {
  return (card?.abilities || []).some((ability) =>
    JSON.stringify(ability.effects || ability.script || []).includes('"nullifyAttack"'),
  );
}

// 応答窓（被ダメ時など）への対抗判断。条件を満たして使えるなら使う
// （インデュア等の資源系。窓ごとに1回だけ判断されるため連打はしない）。
function aiChooseWindowCounter(counters, seat) {
  if (aiIsAdvanced(seat)) {
    counters = counters.filter(({card}) => {
      const ability = aiWithSelected({source:"hand",owner:seat,instanceId:card.instanceId},
        () => findUsableHandAbility(card, {counterOnly:true}));
      if (!ability) return false;
      if (aiIsExpert(seat) && (expertRemovalTargets(seat,card,ability)?.length === 0 ||
          aiCardUsesOps(card,["nullifyPendingAction"]))) return false;
      // 被弾前に防御札を空撃ちしない。除去は相手を選べる窓でのみ使う。
      if (aiCardUsesOps(card, ["preventNextDamage","reduceNextDamage","nullifyAttack"])) return false;
      if (ability.target && aiCardUsesOps(card, ["destroy","returnToHand","restTarget"])) {
        return targetCandidatesFromSpecForOwner(ability.target,seat,{card,ability})
          .some(t=>t.owner!==seat && (!aiCardUsesOps(card,["restTarget"]) || (!t.card.used && seat!==state.active)));
      }
      return true;
    });
  }
  if (aiAdv(seat, "counter") && counters.length > 1) {
    // 上級: 窓に複数あるなら「一番軽い（失うものが少ない）」ものから切る。
    // cardValue が低い＝手札としての価値が低い札を先に消費して、強い札を温存する。
    return [...counters].sort((a, b) => aiEntryValue({ card: a.card }) - aiEntryValue({ card: b.card }))[0];
  }
  return counters[0] || null;
}

function aiShouldUseFinalCard(seat, card, ability) {
  return card.type === "impact"; // 使える必殺技（条件はfinderで検証済み）は撃つ
}

// selectCards の用途推論（設計メモ §3-2）。src/14 selectCardsForScript から呼ばれる。
// DSL明示(purpose/role)が無い時、同一変数を参照する後続の消費opから hostile/friendly/cost/search を導く。
function aiInferScriptSelectPurpose(step, context) {
  const steps = context?.__scriptSteps || [];
  const start = (context?.__scriptIndex ?? -1) + 1;
  const varKey = step.var || step.selection || step.cardVar;
  if (aiIsExpert(context.owner) && varKey && (step.controller || "self") === "self") {
    if (step.from === "hand" && steps.slice(start).some(s => s.op === "moveSelected" &&
        s.var === varKey && s.discard && s.to === "drop") && step.min > 0) return "expertDiscard";
    if (steps.slice(start).some(s => s.op === "moveSelectedToSelectedSoul" &&
        (s.var === varKey || s.soulOfVar === varKey))) return "friendly";
  }
  if (aiIsExpert(context.owner) && step.callable && varKey && (step.controller || "self") === "self" &&
      steps.slice(start).some(s => s.op === "ifSelection" && s.var === varKey &&
        s.then?.some(effect => effect.op === "callSelected" && effect.var === varKey))) return "friendly";
  const targetsOpponent = /opponent|相手/i.test(JSON.stringify(step.from ?? step.zone ?? ""));
  for (let i = start; i < steps.length; i += 1) {
    const next = steps[i];
    const nextVar = next.var || next.selection || next.cardVar;
    if (varKey && nextVar && nextVar !== varKey) {
      continue; // 別変数を消費するopはスキップして更に先を見る
    }
    switch (next.op) {
      case "destroySelected":
      case "restSelected":
        // controller 省略時のエンジン既定は self（scriptControllerMatches / scriptOwnersForController）＝
        // 候補は自軍のみ。自軍から選んで破壊/レストは自己犠牲コスト（最低価値を差し出す）。
        // "opponent"・"any"（両陣営）の時のみ敵対消費（aiChooseSelection の hostile 分岐が相手側を優先）。
        return (step.controller || "self") === "self" ? "cost" : "hostile";
      case "callSelected":
      case "callSelectedAsMonster":
      case "callSelectedToEmptyZones":
      case "stackCallSelected":
      case "placeSelected":
      case "grantKeywordSelected":
      case "modifySelectedStats":
      case "equipSelectedAsItem":
      case "useSelectedCard":
        return "friendly";
      case "gainNameAsSelected":
        return "declare";
      case "payCardCostForSelection":
        if (aiIsExpert(context.owner) && step.from === "soul" && steps.slice(i+1).some(s =>
            s.op === "callSelected" && s.var === varKey)) return "friendly";
        return "cost";
      case "moveSelectedToDeckBottomOrdered":
        return targetsOpponent ? "hostile" : "cost";
      case "moveSelected":
      case "moveSelectedGroup": {
        if (next.discard && step.from === "hand" && steps.slice(i+1).some(op =>
          op.op === "selectCards" && op.controller === "opponent" && op.from === "field" &&
          op.maxFrom?.source === "selectedCount" && op.maxFrom.var === varKey &&
          steps.some(effect => effect.op === "destroySelected" && effect.var === op.var))) return "discardForRemoval";
        const to = next.to || "";
        if (to === "soul" && aiIsExpert(context.owner) && (step.controller || "self") === "self" &&
            context.card?.keywords?.includes("arrival")) {
          if (step.from === "drop") return "loadSoul";
          if (step.from === "field") return "recallSoul";
        }
        if (to === "hand") {
          return targetsOpponent ? "hostile" : "search";
        }
        return targetsOpponent ? "hostile" : "cost"; // soul/gauge/deck/drop への自カード移動はコスト系
      }
      default:
        continue; // ifCondition/log 等の非消費opは読み飛ばす
    }
  }
  return undefined;
}

// カード選択の判断（purpose 駆動。設計メモ Q4/Q5）。
// - cost: 最小価値を差し出す ／ hostile: 相手の最大の脅威を最大数 ／ friendly/search: 最大価値
// - declare/branch: 先頭 ／ rps: ランダム ／ タグ無し: 必須なら先頭min枚・任意は辞退
function aiChooseSelection(normalized, options) {
  if (aiIsExpert(options.promptSeat) && !options.faceDown) {
    const chosen = expertSelection(normalized, options);
    if (chosen) return chosen;
  }
  if (aiIsAdvanced(options.promptSeat) && Array.isArray(options.aiTargetEffects)) {
    const effects = options.aiTargetEffects.filter(effect => effect.target === "$target");
    const hostile = effects.some(e => ["destroy","returnToHand","restTarget","putTargetToGauge"].includes(e.op));
    const boost = effects.some(e => e.op === "modifyStats" && (e.defense > 0 || e.power > 0 || e.critical > 0));
    if (hostile || boost) {
      const owner = hostile ? 1 - options.promptSeat : options.promptSeat;
      const choices = normalized.filter(t => t.owner === owner);
      const attackers = getPendingAttackers();
      const score = t => aiEntryValue(t) + (t.zone === "center" ? 10 : 0) +
        (attackers.some(a => a.zone === t.zone && a.owner === owner) ? 100 : 0);
      if (choices.length) return choices.sort((a,b) => score(b) - score(a)).slice(0,1);
      if (options.allowCancel) return null;
    }
  }
  const purpose = options.purpose;
  const byValueAsc = () => [...normalized].sort((a, b) => aiEntryValue(a) - aiEntryValue(b));
  const byValueDesc = () => [...normalized].sort((a, b) => aiEntryValue(b) - aiEntryValue(a));
  switch (purpose) {
    case "discardForRemoval":
      if (aiIsAdvanced(options.promptSeat)) {
        const enemy = state.players[1 - options.promptSeat];
        const count = Object.values(enemy.field).filter(Boolean).length;
        return byValueAsc().filter(e => !aiAbilityNullifiesAttack(e.card)).slice(0, Math.min(count, options.max));
      }
      // 中級以下は従来の任意コスト選択を使う。
      // falls through
    case "cost":
      if (options.min <= 0) {
        // 「〜まで」型の任意枚数コストは0枚で支払う（最小価値）。以前は allowCancel 時に null＝キャンセルを返し、
        // 支払い全体が失敗してコール自体が中止されていた（X-TD02/0001 ギアゴッドⅦ 等を CPU がコールできない）。
        return [];
      }
      return byValueAsc().slice(0, options.min);
    case "hostile": {
      // 敵対消費（破壊・レスト等）は相手のカードを優先。controller:"any" 等で自軍カードも候補に
      // 並ぶ時は、相手側を価値降順で採り、必須枚数(min)の不足分だけ自軍の最低価値で埋める。
      const own = (entry) => options.promptSeat != null && entry.owner === options.promptSeat;
      const picked = byValueDesc()
        .filter((entry) => !own(entry))
        .slice(0, Math.max(options.max, Math.max(options.min, 1)));
      if (picked.length < options.min) {
        picked.push(...byValueAsc().filter(own).slice(0, options.min - picked.length));
      }
      return picked;
    }
    case "friendly":
    case "search":
      return byValueDesc().slice(0, Math.max(options.min, 1));
    case "fill":
      // R1(2026-10-09): 「N枚まで…置く。N枚置いたら〜」型（D-EB03 アヴァロン等）。上限 max 枚まで、価値の低い順に選ぶ
      // （N枚そろえると追加効果が出るので最大枚数を狙う。以前の「N枚以上あれば N 枚強制」実装での CPU 挙動と同じ選び方）。
      return byValueAsc().slice(0, Math.max(options.max, options.min));
    case "rps":
      return [normalized[aiPrivateRandomInt(normalized.length, options.promptSeat)]];
    case "move": {
      // rulings-f: 同時コールのコール先で使用中/選択済み（occupied）のエリアは避ける（無ければ従来どおり）。
      const free = normalized.filter((entry) => !entry.occupied);
      const center = (free.length ? free : normalized).find((entry) => entry.zone === "center");
      if (center) {
        return [center]; // センター空き（=選択肢に出る）なら防御優先で center へ
      }
      const skip = normalized.find((entry) => entry.key === "skip");
      return [skip || free[0] || normalized[0]];
    }
    case "declare":
    case "branch":
    case "ability-pick":
      return normalized.slice(0, Math.max(options.min, 1));
    default:
      if (options.min <= 0) {
        return options.allowCancel ? null : [];
      }
      return normalized.slice(0, options.min);
  }
}

// R1/R10: CPU 自身の気まぐれ（じゃんけんの手）用の乱数。対戦の乱数列（state.rngSeed/rngCounter＝シャッフル・
// ドロー）を**消費しない**。旧実装は rngInt で state.rngCounter を進めていたが、CPU の判断は記録された応答として
// 再生される（再生時に AI は動かない）ため、再生側だけ rngCounter が進まず以降のシャッフル/ドローが全てズレた。
// (seed, 現在の rngCounter, 対戦内の通し番号, 席) から mulberry32At で導出するので、同じ seed＋同じ手順なら
// フザーの (seed, deckIds, firstSeat) 再現性も保たれる。通し番号は fightId が変わったら 0 に戻す
// （state には置かない＝state を汚すと記録→再生の最終局面比較が CPU の内部状態ぶんズレるため）。
function aiPrivateRandomInt(maxExclusive, seat) {
  if (!(maxExclusive > 0)) {
    return 0;
  }
  if (!state || state.rngSeed == null) {
    return Math.floor(Math.random() * maxExclusive);
  }
  const fightKey = state.fightId ?? null;
  if (aiSession.privateRandom.fightKey !== fightKey) {
    aiSession.privateRandom = { fightKey, count: 0 };
  }
  aiSession.privateRandom.count += 1;
  const salt = (Math.imul(aiSession.privateRandom.count, 0x9e3779b1) ^ ((seat === 1 ? 2 : 1) * 0x85ebca6b)) >>> 0;
  const value = mulberry32At((state.rngSeed ^ salt) >>> 0, (state.rngCounter >>> 0) + 1);
  return Math.floor(value * maxExclusive);
}

// 選択候補の価値（entry.card が疑似カードでも安全に 0 になる）。
function aiEntryValue(entry) {
  try {
    return cardValue(entry?.card);
  } catch (error) {
    return 0;
  }
}

// Yes/No 確認の判断（purpose 駆動）。既定は「はい」（ソウルガード/破壊置換/任意誘発を使う側に倒す）。
function aiDecideConfirm(owner, message, options) {
  switch (options?.purpose) {
    case "pay-optional":
      return false; // コストを払う任意のやり直し等は見送る（資源温存）
    case "scry":
      return true; // デッキ上は残す
    default:
      return true;
  }
}

// --------------------------------------------------------------------------
// UI（index.html の CPUトグル/先攻選択）と人間操作ロック
// --------------------------------------------------------------------------
const aiUi = {
  modeSelect: null,
  firstSelect: null,
  levelSelect: null, // CPUの強さ（初級/中級/上級/超上級）
  restoreRandomDeck: [false, false], // 席ごと: 今回の新規ゲームで「（ランダム）」を実デッキへ展開したか
  prevDeck: [null, null], // 席ごと: CPUモード有効化前にユーザーが選んでいたデッキ（オフ時に復元する）
};

// CPUの手番/思考中は人間の操作（ボタン・盤面タップ）をロックする。
// 例外: pending（対抗確認）中は常に解放する — 応答側の人間は対抗/解決、宣言側の人間も
// 自分の攻撃への攻撃側【対抗】が使えるため（F3）。CPUの判断は pump が担い、実行中は running で守る。
function aiShouldLockHumanControls() {
  if (!aiEnabled() || state?.winner || !Array.isArray(state?.players)) {
    return false;
  }
  // 対抗窓改修: 人間席の対抗窓が開いている間は、その席が手札/場の【対抗】を選んで使えるよう操作を開ける
  // （CPU の行動は窓の解決を待って止まっている）。
  if (state.counterWindow && !isAiSeat(state.counterWindow.responder)) {
    return false;
  }
  if (aiSession.running) {
    return true;
  }
  // 両席CPU（観戦モード）は人間の担当席が無いので常にロックする。pending の解放例外は
  //「人間が対抗を使えるようにする」ためのものなので、担当席が無いなら開ける理由が無い。
  if (aiSession.seats[0] && aiSession.seats[1]) {
    return true;
  }
  if (hasPendingResolution()) {
    return false;
  }
  return isAiSeat(state.active);
}

// CPUモードの選択値 → どの席をCPUが操作するか。旧値 "on"（P2のみ）は後方互換で残す
// （保存済みUI状態やテストが "on" を渡してくる）。
function aiSeatsForMode(value) {
  switch (value) {
    case "on": // 旧値＝P2をCPU
    case "p2":
      return [false, true];
    case "p1":
      return [true, false];
    case "both":
      return [true, true];
    default:
      return [false, false];
  }
}

function aiRefreshSeatsFromUi() {
  aiRefreshLevelFromUi();
  if (!aiUi.modeSelect) {
    return;
  }
  aiSession.seats = aiSeatsForMode(aiUi.modeSelect.value);
}

// CPUの強さ（初級/中級/上級）をUIから取り込む。未設置のページ/ヘッドレスでは既定(初級)のまま。
function aiRefreshLevelFromUi() {
  if (aiUi.levelSelect && aiUi.levelSelect.value) {
    aiSetLevel(aiUi.levelSelect.value);
  }
}

function aiApplyUiLevel() {
  aiRefreshLevelFromUi();
  if (Array.isArray(state?.players)) {
    const names = { beginner: "初級", intermediate: "中級", advanced: "上級", expert: "超上級" };
    addLog("CPUの強さ: " + names[aiSession.levels[1]]);
    render();
  }
}

// CPU席の説明文（ログ用）。
function aiSeatsLabel(seats) {
  if (seats[0] && seats[1]) return "プレイヤー1と2の両方をCPU（観戦）";
  if (seats[0]) return "プレイヤー1をCPU";
  if (seats[1]) return "プレイヤー2をCPU";
  return "";
}

function aiApplyUiMode() {
  const seats = aiSeatsForMode(aiUi.modeSelect?.value);
  const on = seats[0] || seats[1];
  if (!on) {
    // オフは即時反映（暴走時に止められるように）。オンは「次の新規から」= aiBeforeNewGame で反映
    // （進行中のホットシート対戦をCPUが乗っ取らないように。F8）。
    aiSession.seats = [false, false];
  }
  aiEnsureRandomDeckOption(seats);
  if (Array.isArray(state?.players)) {
    // トグルが効いていることを即座にログで可視化（キャッシュ等で src が古い場合はこのログ自体が出ない）。
    addLog(on ? `CPU対戦モード: 次の「新規」から${aiSeatsLabel(seats)}が操作します。` : "CPU対戦モード: オフにしました。");
    render();
  }
}

// 席 → デッキセレクトの id。P1をCPUにできるようにしたので席で引く。
const AI_DECK_SELECT_IDS = ["#p1DeckSelect", "#p2DeckSelect"];

// CPU席のデッキセレクトに「（ランダム）」を先頭追加し既定にする（Q6: 既定ランダム）。
// seats は [P1がCPUか, P2がCPUか]。CPUでなくなった席からは選択肢を外して元のデッキへ戻す（F10）。
function aiEnsureRandomDeckOption(seats) {
  if (typeof document === "undefined") {
    return;
  }
  for (const seat of [0, 1]) {
    const select = document.querySelector(AI_DECK_SELECT_IDS[seat]);
    if (!select || typeof select.querySelector !== "function") {
      continue; // ヘッドレス（dummy element）ではデッキはテスト側が明示指定する
    }
    const on = Boolean(seats?.[seat]);
    const existing = select.querySelector('option[value="__cpu_random__"]');
    if (on && !existing) {
      aiUi.prevDeck[seat] = select.value; // オフに戻した時に復元する（F10）
      const option = document.createElement("option");
      option.value = "__cpu_random__";
      option.textContent = "（ランダム）";
      select.prepend(option);
      select.value = "__cpu_random__";
    } else if (!on && existing) {
      const wasRandom = select.value === "__cpu_random__";
      existing.remove();
      if (wasRandom) {
        const previous = aiUi.prevDeck[seat];
        if (previous && Array.from(select.options || []).some((option) => option.value === previous)) {
          select.value = previous; // 有効化前のユーザー選択デッキへ復元
        } else if (select.options?.length) {
          select.selectedIndex = 0;
        }
      }
      aiUi.prevDeck[seat] = null;
    }
  }
}

// newGame 冒頭フック: CPU席の反映と、デッキ「（ランダム）」の実デッキ解決。
// CPU席だけでなく人間側の席も対象にする（デッキ選択モーダルの「ランダム」で __random__ を選べるため）。
function aiBeforeNewGame() {
  aiRefreshSeatsFromUi();
  aiUi.restoreRandomDeck = [false, false];
  if (typeof document === "undefined") {
    return;
  }
  for (const seat of [0, 1]) {
    const select = document.querySelector(AI_DECK_SELECT_IDS[seat]);
    if (!select || select.value !== "__cpu_random__" || !deckProfiles.length) {
      continue;
    }
    // aiBeforeNewGame は newGame の state 再構築より前に走るため、ここでの rng は前ゲームの seed
    // （初回や未設定時は Math.random）に従う。デッキ選択のランダム性としては十分（B1）。
    const profile = deckProfiles[rngInt(deckProfiles.length)];
    select.value = profile.id;
    aiUi.restoreRandomDeck[seat] = true;
  }
}

// newGame 末尾フック: 先攻の適用（ランダム/選択。Q6）とAIターンスコープのリセット。
function aiAfterNewGame() {
  if (typeof document !== "undefined") {
    for (const seat of [0, 1]) {
      if (!aiUi.restoreRandomDeck[seat]) {
        continue;
      }
      const select = document.querySelector(AI_DECK_SELECT_IDS[seat]);
      if (select) {
        const who = isAiSeat(seat) ? "CPU" : `プレイヤー${seat + 1}`;
        addLog(`${who}のデッキ: ${state.players[seat]?.deckName || selectedDeckProfile(seat)?.name || "ランダム"}`);
        select.value = "__cpu_random__"; // 次の新規ゲームも再抽選
      }
      aiUi.restoreRandomDeck[seat] = false;
    }
  }
  aiSession.turnKey = "";
  aiSession.handledWindows = new WeakSet();
  if (!aiEnabled()) {
    return; // CPUモードOFF: 先攻は従来どおりプレイヤー1固定（既存挙動不変）
  }
  // 先攻決定は newGame と同じ resolveFirstSeat に集約（重複排除）。CPU-UI は "0"/"1"/"random" 値。
  // UI が無い（ヘッドレス）場合は従来どおりランダム。newGame が options.firstSeat で置いた値を上書きする。
  const preference = aiUi.firstSelect?.value;
  const firstSeat = resolveFirstSeat(preference === "0" || preference === "1" ? preference : "random");
  state.active = firstSeat;
  addLog(`CPU対戦: 先攻は${state.players[firstSeat].name}です。`);
}

function aiSetupUi() {
  if (globalThis.__BUDDYFIGHT_TEST__ || globalThis.__BUDDYFIGHT_SERVER__ || globalThis.__BUDDYFIGHT_THIN__) {
    return;
  }
  if (typeof document === "undefined") {
    return;
  }
  const modeSelect = document.querySelector("#cpuModeSelect");
  if (!modeSelect || typeof modeSelect.addEventListener !== "function") {
    return; // このページにCPU UIは無い（play.html 等）
  }
  const speed = document.querySelector("#cpuSpeedSelect");
  if (speed?.addEventListener) {
    const applySpeed = () => {
      aiSession.waitMs = [150, 500, 1000].includes(Number(speed.value)) ? Number(speed.value) : 500;
    };
    try { speed.value = localStorage.getItem("bf-cpu-speed") || "500"; } catch {}
    if (!speed.value) speed.value = "500";
    applySpeed();
    speed.addEventListener("change", () => {
      applySpeed();
      try { localStorage.setItem("bf-cpu-speed", speed.value); } catch {}
    });
  }
  aiUi.modeSelect = modeSelect;
  aiUi.firstSelect = document.querySelector("#cpuFirstSeat");
  modeSelect.addEventListener("change", aiApplyUiMode);
  const levelSelect = document.querySelector("#cpuLevelSelect");
  if (levelSelect && typeof levelSelect.addEventListener === "function") {
    aiUi.levelSelect = levelSelect;
    aiRefreshLevelFromUi(); // リロード時にブラウザが復元した選択値を初期反映
    levelSelect.addEventListener("change", aiApplyUiLevel);
  }
}
aiSetupUi();

// --------------------------------------------------------------------------
// 外部API（UI/テスト用）
// --------------------------------------------------------------------------
globalThis.__buddyfightAiApi = {
  session: aiSession,
  setSeats(seats) {
    aiSession.seats = [Boolean(seats?.[0]), Boolean(seats?.[1])];
  },
  setWaitMs(ms) {
    aiSession.waitMs = Number(ms) || 0;
  },
  // CPUの強さ: "beginner"(既定・従来と同一判断) / "intermediate"(旧上級) / "advanced"(上級) / "expert"(超上級)
  setLevel: (level, seat) => aiSetLevel(level, seat),
  setAdvancedFeatures: (features) => {
    aiSession.advancedFeatures = {
      attack: true, call: true, charge: true, ability: true, counter: true,
      equip: true, flag: true, size: true, ...(features || {}),
    };
  },
  getLevel: (seat) => (seat === 0 || seat === 1 ? aiSession.levels[seat] : aiSession.levels[1]),
  // 判断関数（強さ比較テスト用。スコアだけを純粋に比べられる）
  scoreAttack: (seat, card, target) => aiScoreAttack(seat, card, target),
  scoreCall: (seat, card, zone, options = {}) => aiScoreCall(seat, card, zone, options),
  scoreEquip: (seat, card) => aiScoreEquip(seat, card),
  scoreArrival: (seat, card) => aiScoreArrival(seat, card),
  canPayCardCost: (player, card, purpose) => aiCanPayCardCost(player, card, purpose),
  scoreFieldAbility: (seat, card, abilities) => aiScoreFieldAbility(seat, card, abilities),
  abilityPayoff: (ability) => aiAbilityPayoff(ability),
  enumerateFlagAttacks: (seat) => aiEnumerateFlagAttacks(seat),
  enumerateFieldAbilities: (seat) => aiEnumerateFieldAbilities(seat),
  enumerateAttacks: (seat) => aiEnumerateAttacks(seat),
  chooseCounter: (counters, seat) => aiChooseCounter(counters, seat),
  pickChargeCard: (player) => aiPickChargeCard(player),
  enabled: () => aiEnabled(),
  shouldLockHumanControls: () => aiShouldLockHumanControls(),
  hasWork: () => aiHasWork(),
  pump: () => aiPump(),
  // ヘッドレステスト用アクセサ（state/elements/deckProfiles は let/const のため vm から直接触れない）
  getState: () => state,
  getElements: () => elements,
  getDeckProfiles: () => deckProfiles,
  ui: aiUi,
  applyUiMode: () => aiApplyUiMode(),
};

// 超上級。自分のレシピだけから役割と組み合わせを集計。山札の順序や相手の手札は使わない。
const expertProfiles = new WeakMap();
let expertLibrary;
let expertDefinitions;
function expertSingleSacrifice(card) {
  return card?.costs?.call?.find(c => ["dropOwnFieldCard","dropOwnMonster"].includes(c.op) && (c.amount || 1) === 1);
}

// 場の1枚を支払ってからサイズ判定。上限を増やす設置を失う場合はその分も差し引く。
function expertCallCostChoices(player, card) {
  const cost = expertSingleSacrifice(card);
  if (!cost) return [];
  const choices = cost.op === "dropOwnMonster"
    ? dropOwnMonsterCostCandidates(player,cost.filter,cost.excludeSource ? card.instanceId : null)
    : ownFieldCostCandidates(player,cost.filter);
  const total = getFieldSize(player) + effectiveSizeSafe(card);
  const limit = fieldSizeLimit(player);
  return choices.filter(entry => {
    const removed = fieldZones.includes(entry.zone) ? effectiveSizeSafe(entry.card) : 0;
    const bonus = activeContinuousEffects(entry.card).reduce((n,e) =>
      e.op === "grantFieldSizeLimit" && (e.controller || "self") === "self" ? n + (e.amount || 1) : n,0);
    return total - removed <= limit - bonus;
  });
}

function expertCanSet(seat, card) {
  const p = state.players[seat];
  if (card.type !== "spell" || !hasKeyword(card,"set") || controllerSpellUsePrevented(seat)) return false;
  if (card.uniqueSet && setZones.some(z => p.field[z]?.name === card.name)) return false;
  if (p.setLockedIdsThisTurn?.includes(card.id) || p.setLockedNamesThisTurn?.includes(card.name)) return false;
  return aiWithSelected({source:"hand",owner:seat,instanceId:card.instanceId}, () =>
    canUseCardForFlag(p,card) && checkCardConditions(card.useConditions || [],seat,{card,owner:seat}) &&
    aiCanPayCardCost(p,card,"cast"));
}

// 宣言前は pendingAttack がまだ無いので、攻撃元の条件だけ候補のペアで照合する。
function expertLinkTrigger(seat, attackers) {
  return Object.values(state.players[seat].field).some(card => card?.abilities?.some(a =>
    a.kind === "triggered" && a.event === "allyLinkAttack" && !isAbilityLimitUsed(seat,card,a) &&
    (a.conditions || []).every(condition => condition.op === "pendingAttackBySource"
      ? attackers.some(slot => slot.card === card)
      : checkCondition(condition,seat,{card,owner:seat,attackers}))));
}

function expertRoles(card) {
  const roles = new Set();
  const filters = [];
  const visit = node => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object") return;
    if (node.op) roles.add(node.op);
    if (node.event === "discardedFromHand") roles.add("discardReward");
    if (node.op === "moveSelected" && node.discard) roles.add("discardHand");
    const fieldCondition = ["ownFieldCardExists","ownOtherFieldCardExists","ownFieldCardCountGte","hostMatches"].includes(node.op)
      || (node.op === "cardCount" && node.pile === "field" && (node.cmp || "gte") === "gte" && node.amount > 0);
    const fieldEffect = node.controller === "self" &&
      (node.type === "fieldCard" || ["modifyStats","grantKeyword","grantDestroyImmunity"].includes(node.op));
    if (node.filter && node.controller !== "opponent" && (node.from === "soul" || fieldCondition || fieldEffect)) {
      filters.push(node.filter);
    }
    for (const key of ["target","effects","script","then","else","options","conditions","condition","cost"]) visit(node[key]);
  };
  visit(card.abilities);
  visit(card.costs?.call);
  visit(card.costs?.equip);
  visit(card.costs?.cast);
  visit(card.soulAbilities);
  visit(card.callConditions);
  visit(card.useConditions);
  if (card.callStack?.filter) filters.push(card.callStack.filter);
  if (card.keywords?.includes("arrival")) roles.add("equipSelf");
  if (card.type === "impact" || card.type === "impactMonster") roles.add("finish");
  return {roles, filters};
}

function expertProfile(seat) {
  const profile = deckProfiles.find(p => p.id === state.deckIds[seat]);
  if (!profile) return new Map();
  if (expertLibrary !== cardLibrary) {
    expertLibrary = cardLibrary;
    expertDefinitions = new Map(cardLibrary.map(c => [c.id,c]));
  }
  if (expertProfiles.has(profile)) return expertProfiles.get(profile);
  const plan = new Map();
  for (const [id,count] of profile.recipe) {
    const card = expertDefinitions.get(id);
    if (card) plan.set(id, {...expertRoles(card), count, partners:new Set(), support:0});
  }
  for (const [id, role] of plan) {
    for (const filter of role.filters) {
      if (!filter.attribute && !filter.attributeIn && !filter.attributeIncludes && !filter.nameIncludes &&
          !filter.name && !filter.nameIn && !filter.buddy) continue;
      for (const [other, partner] of plan) {
        if (other === id || role.partners.has(other)) continue;
        const card = expertDefinitions.get(other);
        if (!matchesCardFilter(card, filter, {owner:seat, effectiveSizeOverride:card.size || 0})) continue;
        role.partners.add(other);
        partner.support += role.count;
      }
    }
  }
  expertProfiles.set(profile, plan);
  return plan;
}

function expertKeep(seat, card) {
  const plan = expertProfile(seat);
  const role = plan.get(card?.id);
  if (!role) return 0;
  const p = state.players[seat];
  const has = op => role.roles.has(op);
  const pair = [...p.hand,...Object.values(p.field)].some(c =>
    c && c !== card && (role.partners.has(c.id) || plan.get(c.id)?.partners.has(card.id)));
  let value = pair ? 4 : Math.min(2,role.support / 4);
  if (has("nullifyPendingAction") && !has("chooseBranch") && card.type === "spell" &&
      p.gauge.length > expertGaugeCost(card.costs?.cast) && !p.hand.some(c => c !== card && c.id === card.id)) value += 4;
  if (has("discardReward") && (p.hand.some(c => c !== card && plan.get(c.id)?.roles.has("discardHand")) ||
      setZones.some(z=>plan.get(p.field[z]?.id)?.roles.has("discardAllHand")))) value += 7;
  if (card.abilities?.some(a => a.effects?.some(e => e.op === "preventNextDamage" && e.gainLife))) value += 5;
  if (has("equipSelf") && !p.field.item) value += 5;
  if (card.cannotCallNormally && card.keywords?.includes("tripleAttack") && p.field.item) value += 8;
  if (card.keywords?.includes("set") && !setZones.some(z => p.field[z]?.name === card.name)) value += 7;
  if (has("finish") && state.players[1-seat].life <= 5) value += 5;
  if (has("endAttackPhase") && p.life>3 && p.gauge.length>=2) {
    const hits=fieldZones.map(z=>state.players[1-seat].field[z]).filter(c=>c && !isFaceHiddenCard(c))
      .flatMap(c=>Array(1+(hasKeyword(c,"doubleAttack") ? 1 : 0)).fill(visibleCritical(c)));
    if (hits.length && hits.reduce((sum,n)=>sum+n,0)-Math.max(...hits)>2) value+=7;
  }
  if (has("searchDeckToHand") || has("draw")) value += 2;
  if (has("putTopDeckToGauge") && p.gauge.length < 3) value += 2;
  return value;
}

// 実際の能力選択ダイアログにも、列挙時に評価した能力を渡す。
let expertIntent = null;
async function expertUse(seat, ability) {
  const previous = expertIntent;
  expertIntent = {seat, ability};
  try { await useCardAction(); }
  finally { expertIntent = previous; }
}

function expertHandAbility(seat, card) {
  const choices = findUsableHandAbilities(card);
  const value = a => aiScoreHandUse(seat, card, a) + aiAbilityPayoff(a);
  return choices.reduce((best,a) => !best || value(a) > value(best) ? a : best, null);
}

// 場のカードを消費する防御分岐は自ターンの先払いを避け、攻撃の対抗窓に残す。
function expertGuardBranch(ability) {
  return isCounterAbility(ability) && ability.cost?.some(c => c.op === "dropOwnFieldCard") &&
    ability.script?.some(step => step.op === "chooseBranch" && step.options?.some(option =>
      option.script?.some(effect => effect.op === "preventNextDamage" && effect.all)));
}

// 捨てた時の誘発を手札からの支払いだけで評価。チャージやソウルへの移動では誘発しない。
function expertDiscardReward(seat, card) {
  return card.abilities?.some(a => a.kind === "triggered" && a.event === "discardedFromHand" &&
    !isAbilityLimitUsed(seat,card,a) && checkAbilityConditions(a,seat,{owner:seat,card}));
}

// 条件分岐後の相手の場から1枚選んで破壊する効果だけを扱う。
// 対象がいない間は使わず、対抗では現在攻撃中の札に届くかを確認する。
function expertRemovalTargets(seat,card,ability) {
  const script = ability?.script;
  if (script?.length !== 1 || script[0].op !== "ifCondition") return null;
  const branch = script[0];
  if (branch.condition?.op !== "cardCount" || branch.condition.pile !== "drop") return null;
  const context = {owner:seat,card,ability,vars:{}};
  const steps = checkCondition(branch.condition,seat,context) ? branch.then : branch.else;
  if (steps?.length !== 2) return null;
  const [pick,remove] = steps;
  if (pick.op !== "selectCards" || pick.controller !== "opponent" || pick.from !== "field" ||
      remove.op !== "destroySelected" || pick.var !== remove.var) return null;
  return scriptCardSelectionCandidates(pick,context);
}

function expertMassRest(ability) {
  return ability.script?.some(step => step.op === "selectCards" && step.controller === "opponent" &&
    step.from === "field" && step.maxFrom?.source === "fieldCardCount" &&
    ability.script.some(effect => effect.op === "restSelected" && effect.var === step.var));
}

function expertFieldActions(seat, zone, card, abilities) {
  const actions = [];
  const p = state.players[seat];
  const soul = card.soul || [];
  for (const [index,ability] of abilities.entries()) {
    if (expertGuardBranch(ability) || (isCounterAbility(ability) && expertMassRest(ability))) continue;
    if (ability.target && ability.allowMissingTarget && ability.effects?.some(e => e.op === "destroy" && e.target === "$target") &&
        !targetCandidatesFromSpecForOwner(ability.target,seat,{card,ability}).some(t => t.owner !== seat)) continue;
    const script = ability.script || [];
    const grant = script.find(s => s.op === "grantPhaseCallRight" && s.from === "soul");
    const source = script.find(s => s.op === "selectCards" && s.from === "soul");
    const deploy = ability.phaseCallRight || (source && script.some(s => s.op === "callSelected" && s.var === source.var));
    const repeat = deploy && !ability.limit ? ":" + soul.length : "";
    const key = ["field",card.instanceId,ability.soulSourceCard?.instanceId || "",ability.id || index].join(":") + repeat;
    if (aiSession.usedOnceKeys.has(key)) continue;
    let score = aiScoreFieldAbility(seat, card, [ability]);
    if (script[0]?.op === "moveTopDeckToDrop" && script.some(s => s.then?.some(e => e.op === "putTopDeckToGauge"))) {
      if (p.deck.length <= script[0].amount + 2) continue;
      score += 20;
    }
    const recovery = ability.effects?.find(e => e.op === "moveMatchingDropToHand");
    if (recovery && !p.drop.some(c => matchesCardFilter(c,recovery.filter || {},{owner:seat}))) continue;
    // 複数装備を先に解決し、手札からの追加装備でゲージを使い切らない。
    if (script.filter(s => s.op === "equipSelectedAsItem").length > 1) score += 30;
    if (grant || deploy) {
      const filter = (grant || source)?.filter || {};
      if (!soul.some(c => matchesCardFilter(c, filter))) continue;
      if (fieldZones.every(z => p.field[z] && !p.field[z].used)) continue;
      // 先に既存の攻撃を済ませ、レストした枠を追加攻撃へ回す。
      score = state.phase === "attack" ? 2 : score + 3;
    }
    actions.push({key, score, ability, exec: async () => {
      aiSession.usedOnceKeys.add(key);
      state.selected = {source:"field",owner:seat,zone,instanceId:card.instanceId};
      elements.effectTarget.value = "";
      await expertUse(seat, ability);
    }});
  }
  return actions;
}

function expertSelection(entries, options) {
  const seat = options.promptSeat;
  if (options.aiDiscard || options.purpose === "expertDiscard" || options.purpose === "discardForRemoval") {
    const p = state.players[seat];
    const removal = options.purpose === "discardForRemoval";
    const setup = state.active === seat && state.phase === "main" ? expertSetupPlan(seat) : null;
    const price = e => {
      const card = e.card;
      if (card === setup?.card || card === setup?.partner) return 95;
      if (expertDiscardReward(seat,card)) return aiCardUsesOps(card,["draw","putTopDeckToGauge"]) ? -60 : -50;
      if (aiAbilityNullifiesAttack(card) || expertFinisher(seat,card)) return 100;
      const duplicate = p.hand.some(other => other !== card && other.id === card.id);
      return aiEntryValue(e) + expertKeep(seat,card) + (duplicate ? 0 : 3);
    };
    const ranked = entries.map(entry => ({entry,value:price(entry)})).sort((a,b) => a.value-b.value);
    if (!removal) return ranked.slice(0,options.min).map(v => v.entry);
    // 捨てた枚数だけ除去する。相手の場が薄い時には手札を使い切らない。
    const targets = Object.values(state.players[1-seat].field).filter(Boolean).length;
    return ranked.filter(v => v.value < 100).slice(0,Math.min(targets,options.max)).map(v => v.entry);
  }
  if (options.purpose === "hostile" && options.max === 1 && state.pendingAttack?.defender === seat) {
    const attackers = getPendingAttackers();
    const pick = entries.find(e => e.owner === 1-seat && attackers.some(a => a.card === e.card));
    if (pick) return [pick];
  }
  if (options.purpose === "branch" && state.pendingAction?.responder === seat && expertIntent?.seat === seat) {
    const cancel = entries.find(e => e.option?.script?.some(effect => effect.op === "nullifyPendingAction"));
    if (cancel) return [cancel];
  }
  if (options.purpose === "branch" && state.pendingAttack?.defender === seat) {
    const guard = entries.find(e => e.option?.script?.some(effect => effect.op === "preventNextDamage" && effect.all));
    if (guard) return [guard];
  }
  if (options.purpose === "ability-pick" && expertIntent?.seat === seat) {
    const a = expertIntent.ability;
    const pick = entries.find(e => e.ability === a || (a.id && e.ability?.id === a.id &&
      e.ability.soulSourceCard?.instanceId === a.soulSourceCard?.instanceId));
    if (pick) return [pick];
  }
  if (options.purpose === "cost" && options.min === 1 && options.max === 1 && entries.every(e => e.source === "field")) {
    const source = state.selected?.source === "hand" && state.selected.owner === seat && getSelectedCard();
    if (expertSingleSacrifice(source)) {
      const choices = expertCallCostChoices(state.players[seat],source);
      const valid = entries.filter(e => choices.some(c => c.card === e.card));
      if (valid.length) return valid.sort((a,b) => aiEntryValue(a)-aiEntryValue(b)).slice(0,1);
    }
  }
  // lookTopSelectToCall が公開した候補のみを使い、支払えない任意コールは辞退。
  if (options.purpose === "call" && options.min === 0 && options.max === 1) {
    const p = state.players[seat];
    return entries.filter(e => e.card && aiCanPayCardCost(p,e.card,"call"))
      .sort((a,b) => aiEntryValue(b)-aiEntryValue(a)).slice(0,1);
  }
  if (options.aiCallZone) {
    const field = state.players[seat].field;
    const price = e => !field[e.zone] ? 0 : (field[e.zone].used ? 1 : 100) + cardValue(field[e.zone]);
    return [...entries].sort((a,b) => price(a)-price(b)).slice(0,1);
  }
  if (options.purpose === "recallSoul" && options.min === 0) {
    // 回収してもセンターの壁は残す。再コールで使い回せる攻撃済みの札だけを戻す。
    return entries.filter(e => e.zone !== "center" && e.card?.used).slice(0,options.max);
  }
  const fusion = options.aiTargetEffects?.some(e => e.op === "moveSelfToTargetSoul");
  if (options.aiRecover) {
    const p = state.players[seat];
    const ranked = entries.map(entry => {
      const card = entry.card;
      let score = aiEntryValue(entry) + 2 * expertKeep(seat,card);
      if (aiAbilityNullifiesAttack(card) && !p.hand.some(aiAbilityNullifiesAttack)) score += 18;
      if (card.type === "monster" && effectiveSizeSafe(card) + getFieldSize(p) <= fieldSizeLimit(p) &&
          !card.cannotCallNormally && aiCanPayCardCost(p,card,"call")) score += 9;
      if (card.type === "impactMonster" && aiCanPayCardCost(p,card,"call")) score += 10;
      return {entry,score};
    });
    return ranked.sort((a,b) => b.score-a.score).slice(0,options.max).map(v => v.entry);
  }
  if (!fusion && !options.aiLoadSoul && !["search","loadSoul"].includes(options.purpose)) return;
  const value = e => aiEntryValue(e) + 3 * expertKeep(seat,e.card) +
    (fusion && hasKeyword(e.card,"soulguard") && !e.card.soul?.length ? 12 : 0);
  return [...entries].sort((a,b) => value(b)-value(a)).slice(0,options.max);
}

function expertGaugeCost(costs) {
  return (costs || []).reduce((v,c) => v + (c.op === "payGauge" ? Number(c.amount) || 0 : 0),0);
}

// 場の1枚をコストにする必殺モンスター用のゲージとコール先を確保する。
function expertImpactCall(seat) {
  const p = state.players[seat];
  if ((state.impactMonsterCallsThisTurn?.[seat] || 0) > 0) return null;
  for (const card of p.hand) {
    if (card.type !== "impactMonster" || card.cannotCallNormally || card.callStack ||
        !aiCanPayCardCost(p,card,"call") || !aiCallDeclarable(seat,card)) continue;
    const sacrifice = expertSingleSacrifice(card);
    if (!sacrifice || !expertCallCostChoices(p,card).length) continue;
    const slot = fieldZones.find(z => !p.field[z] && !isCallZoneBlocked(seat,card,z));
    if (slot) return {gauge:expertGaugeCost(card.costs.call),card};
  }
  return null;
}

// 既に条件を満たす直接ダメージ必殺技の支払いと空きセンターを温存する。
function expertFinisher(seat, card) {
  if (card.type !== "impact") return null;
  const p = state.players[seat];
  return aiWithSelected({source:"hand",owner:seat,instanceId:card.instanceId}, () => {
    if (!checkCardConditions(card.useConditions || [],seat,{card,owner:seat})) return null;
    for (const a of card.abilities || []) {
      if (a.kind !== "impact" || !a.effects?.some(e => e.op === "dealDamage" && e.player === "opponent" &&
          e.amount >= state.players[1-seat].life)) continue;
      const gauge = expertGaugeCost(a.cost || card.costs?.cast);
      if (gauge > p.gauge.length || !checkAbilityConditions(a,seat,{card,owner:seat}) ||
          !canSatisfyAbilityScript(card,a,seat) || isAbilityLimitUsed(seat,card,a)) continue;
      return {gauge, open:(a.conditions || []).some(c => c.op === "bothCentersEmpty")};
    }
    return null;
  });
}

function expertRemainingStrikes(card) {
  // 旧形式の使用回数を補完する際も実カードには書き込まない。
  const uses = ensureMultiAttackUses({...card});
  let count = 1;
  if (!card.cannotStandThisTurn) {
    for (const {n,keyword} of MULTI_ATTACK_KEYWORDS) {
      if (hasKeyword(card,keyword)) count = Math.max(count,n-(uses[n] || 0));
    }
  }
  return count;
}

// 登場時に確定するゲージの入れ替えと、手札からのサイズ0追加コール。
// 対象・条件・任意コストのある誘発は実解決まで保留する。
function expertEntryPlan(card) {
  let refresh=null, deploy=null;
  for (const a of card.abilities || []) {
    if (a.event!=="enter" || a.kind!=="triggered" || a.conditions?.length || a.cost?.length ||
        a.optional || a.target || a.limit) continue;
    const [back,charge]=a.effects || [];
    if (a.effects?.length===2 && back.op==="moveGaugeToDeckAndShuffle" &&
        charge.op==="putTopDeckToGauge" && Number.isInteger(charge.amount) &&
        !back.conditions?.length && !charge.conditions?.length) refresh=charge.amount;
    const [pick,call]=a.script || [];
    if (a.script?.length===2 && pick.op==="selectCards" && pick.from==="hand" &&
        pick.controller==="self" && pick.max===1 && call.op==="callSelectedToEmptyZones" &&
        call.var===pick.var && !call.payCost && call.grantConditionalSize?.unconditional &&
        call.grantConditionalSize.size===0) deploy={filter:pick.filter || {},zones:call.zones || fieldZones};
  }
  return {refresh,deploy};
}

function expertStackLifeCost(seat,base) {
  if (!base || state.suppressLifeLinkThisTurn?.[seat] || isAbilitiesNullified(base) ||
      isLifeLinkNullifiedBy(base,seat)) return 0;
  return hasInstantLifeLink(base) ? Infinity : lifeLinkAmount(base);
}

function expertStackMatches(base,stack) {
  if (!base || !stack) return false;
  return (!stack.nameIncludes || base.name.includes(stack.nameIncludes)) &&
    (!stack.attribute || base.attributes?.includes(stack.attribute)) &&
    (!stack.attributeIn?.length || stack.attributeIn.some(a=>base.attributes?.includes(a))) &&
    (!stack.filter || matchesCardFilter(base,stack.filter));
}

// 双方の手札と場を失う起動。相手の捨て札誘発は予測せず、公開枚数と自分の再展開だけを評価する。
function expertResetPlan(seat,candidates) {
  const p=state.players[seat], enemy=state.players[1-seat];
  for (const c of candidates) {
    const effects=c.action.ability?.effects || [];
    if (c.kind!=="field" || c.gauge>p.gauge.length ||
        !effects.some(e=>e.op==="destroy" && e.scope==="all" && !e.filter && !e.conditions?.length) ||
        !["self","opponent"].every(player=>effects.some(e=>e.op==="discardAllHand" && e.player===player))) continue;
    const own=Object.values(p.field).filter(v=>v && v!==c.card);
    const opposing=Object.values(enemy.field).filter(Boolean);
    const ready=own.filter(v=>!v.used && v.type==="monster").reduce((s,v)=>s+visibleCritical(v),0);
    const lethal=!enemy.field.center && ready>=enemy.life;
    let gauge=p.gauge.length-c.gauge, life=p.life, free=fieldSizeLimit(p), draw=0, bodies=0;
    for (const card of p.hand) {
      if (!expertDiscardReward(seat,card)) continue;
      for (const a of card.abilities.filter(a=>a.event==="discardedFromHand" && !a.conditions?.length)) {
        for (const e of a.effects || []) {
          if (e.op==="draw" && !e.conditions?.length) draw+=e.amount || 1;
          if (e.op==="putTopDeckToGauge" && !e.conditions?.length) gauge+=e.amount || 1;
        }
        const steps=a.script || [];
        if (!steps.some(s=>s.op==="callSelected") || !steps.some(s=>s.op==="selectCards" &&
            s.from==="drop" && s.filter?.name===card.name)) continue;
        const cost=steps.find(s=>s.op==="payCost")?.cost || [];
        const pay=expertGaugeCost(cost), hp=cost.filter(s=>s.op==="payLife").reduce((sum,s)=>sum+s.amount,0);
        if (gauge<pay || life<=hp || free<card.size || bodies>=fieldZones.length) continue;
        gauge-=pay;
        life-=hp;
        free-=card.size;
        bodies++;
      }
    }
    const balance=opposing.length+enemy.hand.length-own.length-p.hand.length+2*draw+3*bodies;
    if (!lethal && (balance>=2 || (balance>=0 && (bodies || draw)) ||
        (p.life<=3 && opposing.length>own.length))) return c.action;
    // 不利な交換を避けて次ターンの選択肢に残す。
    c.score=0;
  }
  return null;
}

// 実際に選べる初手と、展開後だけ可能になる仮の手を分離する。
// ドローは枚数だけを加算し、未知のカードには行動を割り当てない。
function expertMainForecast(seat, candidates, available, reserve, allowUnlock) {
  const p = state.players[seat], foe = state.players[1-seat];
  const cache = new Map();
  function unit(card) {
    if (!cache.has(card)) cache.set(card,{
      card, id:card.instanceId, size:effectiveSizeSafe(card), soul:card.soul?.length || 0,
      power:visiblePower(card), critical:visibleCritical(card), defense:visibleDefense(card),
      strikes:card.used || card.cannotAttackThisTurn ? 0 : expertRemainingStrikes(card),
      pierce:hasKeyword(card,"penetrate"), guard:hasKeyword(card,"soulguard"),
      through:hasKeyword(card,"canAttackWithCenter"), throughLarge:hasKeyword(card,"canAttackWithSize3Center")
    });
    return cache.get(card);
  }
  const field = {};
  for (const [zone,card] of Object.entries(p.field)) if (card) field[zone] = unit(card);
  const start = {field, free:fieldSizeLimit(p)-getFieldSize(p), gauge:available, life:p.life,
    hand:p.hand.length, known:p.hand.length, deck:p.deck.length, damage:0, spent:[], activated:[], limits:[], score:0, line:[]};
  const total = (steps,op) => (steps || []).reduce((v,s) =>
    v + (s.op === op && !s.amountFrom && !s.condition && !s.conditions?.length ? Number(s.amount ?? 1) || 0 : 0),0);
  // ドロップから1枚選んでコールする一本道だけを扱う。未知の山札は列挙しない。
  function dropCalls(c,a) {
    if (a?.script?.length!==2) return;
    const [pick,call]=a.script;
    if (pick.op!=="selectCards" || pick.from!=="drop" || pick.controller!=="self" || pick.max!==1 ||
        call.op!=="callSelectedToEmptyZones" || call.var!==pick.var || call.payCost!=="call") return;
    return scriptCardSelectionCandidates(pick,{owner:seat,card:c.card,ability:a,vars:{}})
      .filter(e=>e.owner===seat && canCallCardNow(seat,e.card,{from:"drop"}))
      .sort((a,b)=>aiEntryValue(b)-aiEntryValue(a)).map(({card})=>{
        const cost=cardCostSteps(p,card,"call",{callFromZone:"drop"});
        const steps=cost.exists ? cost.steps : legacyCostToSteps(p,card,"call");
        if (steps.some(s=>!["payGauge","payLife"].includes(s.op))) return null;
        const zones=(call.zones || fieldZones).filter(z=>!isCallZoneBlocked(seat,card,z));
        return {unit:unit(card),zones,gauge:expertGaugeCost(steps),life:total(steps,"payLife")};
      }).filter(Boolean);
  }
  function describe(c) {
    const a = c.action.ability;
    const entry = c.slot && fieldZones.includes(c.slot) && c.card && expertEntryPlan(c.card);
    const allies = entry?.deploy && p.hand.filter(card=>card!==c.card && card.type==="monster" &&
      matchesCardFilter(card,entry.deploy.filter,{owner:seat}) && canCallCardNow(seat,card,{from:"hand"}))
      .sort((a,b)=>cardValue(b)-cardValue(a));
    const sacrifice = c.slot && expertSingleSacrifice(c.card) &&
      expertCallCostChoices(p,c.card).sort((a,b)=>aiEntryValue(a)-aiEntryValue(b))[0]?.zone;
    const effects = a?.effects?.length ? a.effects : a?.script || [];
    const fusion = effects.some(e => e.op === "moveSelfToTargetSoul") && a.target?.controller === "self";
    const costs = c.costs || [];
    const limit = a && c.card && normalizedAbilityLimit(a);
    const limitKey = limit?.scope === "turn" ? abilityLimitKey(c.card,a,limit) : null;
    return {...c, entry, allies, limitKey, summons:dropCalls(c,a), sacrifice, soulCost:total(costs,"discardSoul"), unit:c.card && unit(c.card), fusion, filter:a?.target?.filter || {},
      mill:total(costs,"moveTopDeckToDrop")+total(costs,"putTopDeckToDrop")+total(effects,"moveTopDeckToDrop"), rest:costs.some(s => s.op === "restSource"), discard:total(costs,"discardHand"),
      lifeCost:total(costs,"payLife"), lifeGain:total(effects.filter(e=>e.player !== "opponent"),"gainLife"),
      draw:total(effects,"draw"), charge:total(effects,"putTopDeckToGauge"),
      damage:total(effects.filter(e=>e.player === "opponent"),"dealDamage")};
  }
  const roots = [...candidates].sort((a,b)=>b.score-a.score).slice(0,10).map(describe);
  if (!roots.length) return null;
  // 必殺モンスターはメインの行動には含めず、終了盤面からファイナルの重ね先と追加コールを評価。
  const finishers=[];
  if (allowUnlock && !state.impactMonsterCallsThisTurn?.[seat]) for (const card of p.hand) {
    if (card.type!=="impactMonster" || !card.callStack || card.cannotCallNormally ||
        card.callConditions?.length || !aiCallDeclarable(seat,card)) continue;
    const costs=cardCostSteps(p,card,"call").steps;
    if (costs.some(c=>c.op!=="payGauge")) continue;
    const slots=fieldZones.filter(z=>!isCallZoneBlocked(seat,card,z));
    const plan=describe({card,slot:slots[0],action:{},costs});
    finishers.push({...plan,slots,gauge:expertGaugeCost(costs)});
  }
  function finalValue(b) {
    let value=0;
    for (const f of finishers) {
      if (!b.known || b.gauge<f.gauge || b.spent.includes(f.unit.id)) continue;
      const base=f.slots.find(z=>expertStackMatches(b.field[z]?.card,f.card.callStack) &&
          b.free+b.field[z].size>=f.unit.size && expertStackLifeCost(seat,b.field[z].card)<b.life);
      if (!base) continue;
      const ally=b.known>=2 && f.allies?.find(card=>!b.spent.includes(card.instanceId) &&
          f.entry.deploy.zones.some(z=>!b.field[z] && !isCallZoneBlocked(seat,card,z)));
      value=Math.max(value,6+f.unit.critical+(ally ? 9+unit(ally).critical : 0));
    }
    return value;
  }
  const follow = [...roots];
  // 登場時のゲージ補充後、同じ枠に重ねる手順も候補にする。
  if (allowUnlock && roots.some(c=>c.entry?.refresh!=null)) {
    for (const card of p.hand) {
      if (!card.callStack || card.callConditions?.length || card.cannotCallNormally ||
          card.type!=="monster" || !aiCallDeclarable(seat,card)) continue;
      const costs=cardCostSteps(p,card,"call").steps;
      if (costs.some(s=>s.op!=="payGauge")) continue;
      const gauge=expertGaugeCost(costs);
      for (const slot of fieldZones) {
        if (field[slot] || isCallZoneBlocked(seat,card,slot) ||
            !roots.some(c=>c.slot===slot && c.entry?.refresh>=gauge && expertStackMatches(c.card,card.callStack))) continue;
        follow.push(describe({kind:"call-stack",id:card.instanceId,card,slot,gauge,costs,
          score:4+cardValue(card)/10,action:{key:"call-stack:"+card.instanceId+":"+slot}}));
      }
    }
  }
  // ゲージ不足・満員で列挙されなかった単純な通常コールを再評価する。
  if (allowUnlock && roots.some(c=>c.charge || c.fusion || c.card?.abilities?.some(a=>
      a.effects?.some(e=>e.op === "moveSelfToTargetSoul" || e.op === "putTopDeckToGauge")))) {
    for (const card of p.hand) {
      if (card.type !== "monster" || !isCallableMonster(card) || card.cannotCallNormally ||
          card.callStack || card.callConditions?.length || !aiCallDeclarable(seat,card)) continue;
      const cost = cardCostSteps(p,card,"call");
      const costs = cost.exists ? cost.steps : legacyCostToSteps(p,card,"call");
      if (costs.some(s=>s.op !== "payGauge")) continue;
      const gauge = expertGaugeCost(costs);
      for (const slot of fieldZones) {
        const id = card.instanceId;
        if (isCallZoneBlocked(seat,card,slot) || candidates.some(c=>c.id===id && c.slot===slot)) continue;
        if (!field[slot] && gauge<=available && unit(card).size<=start.free) continue;
        follow.push(describe({kind:"call",id,card,slot,gauge,costs,score:3+unit(card).critical,
          action:{key:"call:"+id+":"+slot}}));
      }
    }
  }
  // 新規コール・着任後の単純な場の起動。条件分岐・選択スクリプトは実解決後に再計画する。
  for (const u of new Set(follow.filter(c=>c.slot && c.unit).map(c=>c.unit))) {
    for (const a of u.card.abilities || []) {
      if (a.kind !== "activated" || !a.timing?.includes("main") || a.fromHandOnly || a.fromSoulOnly ||
          isAbilityLimitUsed(seat,u.card,a) ||
          a.conditions?.some(s=>s.op !== "sourceZoneIn") || a.script?.length ||
          a.cost?.some(s=>!["payGauge","restSource","payLife"].includes(s.op)) ||
          !a.effects?.some(e=>["moveSelfToTargetSoul","putTopDeckToGauge"].includes(e.op))) continue;
      follow.push(describe({kind:"field",id:u.id,card:u.card,gauge:expertGaugeCost(a.cost),
        costs:a.cost,score:5,action:{key:"field:"+u.id+":"+a.id,ability:a}}));
    }
  }
  function advance(b,c) {
    const active = c.kind === "field", hand = !active && c.kind !== "drop";
    const source = active && Object.keys(b.field).find(z=>b.field[z].id===c.id);
    if (active && (!source || b.activated.includes(c.id) ||
        c.action.ability?.conditions?.some(s=>s.op==="sourceZoneIn" && !s.zones.includes(source)))) return;
    if (!active && b.spent.includes(c.id)) return;
    if (c.limitKey && b.limits.includes(c.limitKey)) return;
    if (c.gauge>b.gauge || c.lifeCost>=b.life || b.hand < Number(hand)+c.discard) return;
    if (hand && b.known<=0) return;
    const n = {...b,field:{...b.field},gauge:b.gauge-c.gauge+c.charge,
      life:b.life-c.lifeCost+c.lifeGain+Number(c.kind==="buddycall"),
      hand:b.hand-Number(hand)-c.discard+c.draw, known:Math.min(b.known-Number(hand),b.hand-Number(hand)-c.discard),
      deck:b.deck-c.draw-c.charge-c.mill, damage:b.damage+c.damage,
      line:[...b.line,c.action.key],score:b.score+c.score*0.65**b.line.length};
    if (c.limitKey) n.limits=[...b.limits,c.limitKey];
    if (active) n.activated=[...b.activated,c.id];
    else n.spent=[...b.spent,c.id];
    if (c.summons?.length) {
      const summon=c.summons.find(t=>t.gauge<=n.gauge && t.life<n.life && t.unit.size<=n.free &&
        !b.spent.includes(t.unit.id) && t.zones.some(z=>!n.field[z]));
      if (!summon && b.line.length) return;
      if (summon) {
        const z=summon.zones.find(z=>!n.field[z]);
        n.field[z]=summon.unit;
        n.free-=summon.unit.size;
        n.gauge-=summon.gauge;
        n.life-=summon.life;
        n.spent=[...n.spent,summon.unit.id];
        n.score+=(5+summon.unit.critical)*0.65**b.line.length;
      }
    }
    if (c.sacrifice) {
      if (!b.field[c.sacrifice] || b.field[c.sacrifice] !== field[c.sacrifice]) return;
      if (fieldZones.includes(c.sacrifice)) n.free+=b.field[c.sacrifice].size;
      delete n.field[c.sacrifice];
    }
    if (c.slot && c.unit) {
      const old = b.field[c.slot];
      if (old && b.line.length && old !== field[c.slot] && c.kind!=="call-stack") return;
      if (!isItemZone(c.slot)) {
        if (old && c.kind !== "call-stack" && !c.card.callStack) return;
        if (c.kind==="call-stack" && !expertStackMatches(old?.card,c.card.callStack)) return;
        if (c.kind==="call-stack") {
          n.life-=expertStackLifeCost(seat,old.card);
          if (n.life<=0) return;
        }
        n.free += (old?.size || 0)-c.unit.size;
        if (n.free<0 && b.line.length) return;
      }
      n.field[c.slot] = {...c.unit,soul:c.unit.soul+(c.kind==="call-stack" ? 1+old.soul : 0)};
      if (c.entry?.refresh!=null) {
        n.deck+=n.gauge-c.entry.refresh;
        n.gauge=c.entry.refresh;
      }
      if (c.allies && n.known>0) {
        const ally=c.allies.find(card=>!n.spent.includes(card.instanceId));
        const zone=ally && c.entry.deploy.zones.find(z=>!n.field[z] && !isCallZoneBlocked(seat,ally,z));
        if (zone) {
          n.field[zone]={...unit(ally),size:0};
          n.spent=[...n.spent,ally.instanceId];
          n.known--;
          n.hand--;
          n.score+=(8+unit(ally).critical)*0.65**b.line.length;
        }
      }
    }
    if (active && (c.rest || c.soulCost)) {
      const u = b.field[source];
      if (u.soul<c.soulCost) return;
      n.field[source] = {...u,strikes:c.rest ? 0 : u.strikes,soul:u.soul-c.soulCost};
    }
    if (c.fusion && c.card) {
      const zone = Object.keys(n.field).find(z=>z!==source &&
        matchesCardFilter(n.field[z].card,c.filter,{owner:seat}));
      if (!zone) return;
      const host = {...n.field[zone]};
      host.soul++;
      for (const e of c.card.soulContinuous || []) {
        if (e.condition || e.conditions?.length || !matchesCardFilter(host.card,e.filter || {},{owner:seat})) continue;
        if (e.op === "modifyStats") for (const k of ["power","defense","critical"]) host[k]+=Number(e[k])||0;
        if (e.op === "grantKeyword" && e.keyword==="soulguard") host.guard=true;
      }
      n.field[zone] = host;
      if (active) {
        if (fieldZones.includes(source)) n.free+=b.field[source].size;
        delete n.field[source];
      }
    }
    return n;
  }
  const enemy = Object.entries(foe.field).filter(([z,c])=>c && !isFaceHiddenCard(c) &&
    (fieldZones.includes(z)||isItemZone(z))).map(([z,c])=>({...unit(c),zone:z}));
  const wall = enemy.find(u=>u.zone==="center");
  const armor = Math.max(0,...enemy.filter(u=>isItemZone(u.zone) && isDefenseItem(u.card)).map(u=>u.defense));
  const incoming = enemy.reduce((v,u)=>v+(isItemZone(u.zone) && wall && !u.through ? 0 : Math.max(0,u.critical)),0);
  // 攻撃フェイズで再探索する前の概算。最小限の打点でセンターを突破し、残る打点を数える。
  function evaluate(b) {
    const strikes = [];
    for (const [z,u] of Object.entries(b.field)) {
      if (!fieldZones.includes(z) && !isItemZone(z)) continue;
      if (isItemZone(z) && b.field.center && !u.through && !(u.throughLarge && b.field.center.size===3)) continue;
      if (u.card.cannotAttackZones?.includes(z)) continue;
      if (state.fieldAttackBanThisTurn?.[seat] || fieldZones.includes(z) && state.monsterAttackForbidden?.[seat]) continue;
      for (let i=0;i<Math.min(3,u.strikes);i++) strikes.push(u);
    }
    let damage=b.damage, blocks=wall ? 1+(wall.guard ? wall.soul : 0) : 0;
    strikes.sort((a,b)=>b.critical-a.critical);
    const limit = state.turnCount===1 ? 1 : 3;
    for (let i=0;i<limit && strikes.length;i++) {
      if (blocks) {
        const breaker = strikes.filter(u=>u.power>=wall.defense)
          .sort((a,b)=>(a.pierce ? 0 : a.critical)-(b.pierce ? 0 : b.critical))[0];
        if (!breaker) break;
        strikes.splice(strikes.indexOf(breaker),1);
        if (breaker.pierce) damage+=breaker.critical;
        blocks--;
      } else {
        const hit = strikes.findIndex(u=>u.power>=armor);
        if (hit<0) break;
        damage+=strikes.splice(hit,1)[0].critical;
      }
    }
    const center = b.field.center;
    const danger = incoming>=b.life && !center;
    const lethal = damage>=foe.life;
    let value = b.score + Math.min(foe.life,damage)*0.6 + finalValue(b);
    if (lethal) value+=foe.hand.length ? 12 : 24;
    if (!lethal && danger) value-=10;
    if (!lethal && b.gauge<reserve) value-=6;
    if (center?.guard && center.soul) value+=2;
    if (b.deck<=0 && start.deck>0) value-=100;
    return {value,damage,danger,lethal};
  }
  // 攻撃へ移る選択肢も比較する。レスト・合体で致死打点を失う場合などは起動を見送る。
  const pass=evaluate(start);
  let best={...pass,action:null,board:start};
  function search(b,first) {
    const result = evaluate(b);
    if (result.value>best.value) best={...result,action:first,board:b};
    if (b.line.length===3 || b.damage>=foe.life || (b.deck<=0 && start.deck>0)) return;
    let width=0;
    for (const c of follow) {
      const next = advance(b,c);
      if (next) {
        search(next,first);
        if (++width===10) break;
      }
    }
  }
  for (const c of roots) {
    const b=advance(start,c);
    if (b) search(b,c.action);
  }
  return best;
}

// 実行するのは現在の盤面で列挙された合法な初手だけ。
function expertPlanMain(seat, actions) {
  const p = state.players[seat];
  const plan = expertProfile(seat);
  const finish = p.hand.map(c => expertFinisher(seat,c)).find(Boolean) || expertImpactCall(seat);
  const setup = !finish && expertSetupPlan(seat);
  const reserve = !finish && !setup ? expertCounterReserve(seat) : 0;
  const available = p.gauge.length - (finish?.gauge || 0);
  const candidates = [];
  for (const action of actions) {
    if (!(action.score > 0)) continue;
    const [kind,id,zone] = action.key.split(":");
    const card = kind === "field" ? Object.values(p.field).find(c=>c?.instanceId===id) : p.hand.find(c => c.instanceId === id);
    const role = kind==="field" ? null : plan.get(card?.id);
    const call = ["call","buddycall","call-stack"].includes(kind);
    const equip = kind === "equip" || kind === "arrive" || action.ability?.effects?.some(e => e.op === "equipSelf");
    const slot = call ? zone : equip ? "item" : null;
    const purpose = call ? "call" : kind === "arrive" ? "arrival" : kind === "use" ? "cast" : kind;
    let costs = [];
    if (card && action.ability) costs = adjustedAbilityCostSteps(p,card,action.ability);
    else if (card) {
      const cost = cardCostSteps(p,card,purpose);
      costs = cost.exists ? cost.steps : legacyCostToSteps(p,card,purpose);
    }
    const gauge = expertGaugeCost(costs);
    if (role?.roles.has("nullifyPendingAction") && kind === "use" &&
        action.ability?.script?.some(s => s.op === "chooseBranch") &&
        !setZones.some(z => state.players[1-seat].field[z])) continue;
    if (setup && (p.field.center || p.life > 5) && !role?.roles.has("draw")) {
      if (call && (setup.empty || card === setup.partner ||
          effectiveSizeSafe(card) + effectiveSizeSafe(setup.card) + getFieldSize(p) > fieldSizeLimit(p))) continue;
      if (gauge > 0 && !role?.roles.has("putTopDeckToGauge") && !role?.roles.has("destroy")) continue;
    }
    // 既に戦える場なら、低優先度の行動で相手ターンの対抗コストを崩さない。
    if (reserve && gauge > 0 && p.gauge.length - gauge < reserve && action.score < 6 &&
        !call && !equip && !role?.roles.has("putTopDeckToGauge") && !role?.roles.has("draw")) continue;
    if (kind === "use" && expertRemovalTargets(seat,card,action.ability)?.length === 0) continue;
    if (finish && (gauge > available || (finish.open && slot === "center") ||
        (call && finish.card && !fieldZones.some(z => z !== slot && !p.field[z] && !isCallZoneBlocked(seat,finish.card,z))))) continue;
    if (kind === "use" && card?.type === "spell" && action.ability?.effects?.some(e =>
        ["preventNextDamage","reduceNextDamage","preventAllDamageThisTurn"].includes(e.op)) &&
        isCounterAbility(action.ability)) continue;
    if (slot === "center" && !p.field.center && p.field.item && visibleCritical(p.field.item) >= 2 &&
        !hasKeyword(p.field.item,"canAttackWithCenter") && p.life > 3) continue;
    let score = action.score;
    if (equip && card?.allowExtraItemEquip && !p.field.item) score += 12;
    if (equip && !p.field.item && role?.roles.has("equipSelf")) score += 9;
    if (kind === "use" && costs?.some(c => c.op === "discardHand") &&
        p.hand.some(c => c !== card && expertDiscardReward(seat,c))) score += 12;
    // 登場で手札を捨てた枚数だけ破壊する場合、相手の展開を待つ価値を考慮する。
    if (call && role?.roles.has("destroySelected") && role.roles.has("discardHand") &&
        card.abilities?.some(a => a.event === "enter" && a.script?.some(step => step.maxFrom?.source === "selectedCount"))) {
      const targets = Object.values(state.players[1-seat].field).filter(Boolean).length;
      if (targets && p.hand.length > 1) score += Math.min(3,targets,p.hand.length-1) * 9;
      else if (!targets && p.life > 5 && p.hand.some(c => c !== card && c.type === "monster" &&
          !c.cannotCallNormally && aiCanPayCardCost(p,c,"call"))) score -= 9;
    }
    if (role?.roles.has("moveSelfToTargetSoul") && kind === "use") score += 5;
    if (role?.roles.has("putTopDeckToGauge") && p.gauge.length < 2) score += 6;
    if (role?.roles.has("searchDeckToHand")) score += 4;
    if (call && role?.support) {
      // 手札の効果を解禁でき、まだ同じ役割の札が場にないなら優先。
      const unlock = p.hand.some(c => {
        const partners = plan.get(c.id)?.partners;
        return partners?.has(card.id) && !Object.values(p.field).some(other => other && partners.has(other.id));
      });
      if (unlock) score += 4 + Math.min(2,role.support / 4);
    }
    candidates.push({action,id,slot,gauge,kind,card,costs,score});
  }
  const reset=expertResetPlan(seat,candidates);
  if (reset) return reset;
  const result = expertMainForecast(seat,candidates.filter(c=>c.score>0),available,reserve,!finish && !setup);
  return result?.action || null;
}

function expertPlanAttack(seat, actions) {
  const prior = expertBaselineAttack(seat, actions);
  if (state.turnCount === 1 || !prior || !/^(attack|flagattack|link):/.test(prior.key)) return prior;
  const forecast = expertAttackForecast(seat, actions, prior);
  return forecast?.action || prior;
}

// 実盤面に触れるのは投影時だけ。探索中は残り攻撃回数、ソウル枚数、ライフを分岐ごとに更新する。
function expertAttackForecast(seat, actions, prior) {
  const p = state.players[seat], foe = state.players[1-seat];
  if (Object.values(foe.field).some(isFaceHiddenCard)) return null;
  const slots = new Map();
  for (const [zone,card] of Object.entries({...p.field,flag:p.flag})) {
    if (card) slots.set(card.instanceId,{owner:seat,zone,card});
  }
  const units = new Map(), strikes = [], walls = {}, guards = {}, moves = [];
  for (const action of actions) {
    if (action.score <= 0 || !/^(attack|flagattack|link):/.test(action.key)) continue;
    const [,ids,target] = action.key.split(":");
    const group = ids.split("+").map(id => slots.get(id));
    if (!group.every(Boolean)) return null;
    const attackers = group.map(slot => {
      if (!units.has(slot)) {
        const card = slot.card;
        const count = expertRemainingStrikes(card);
        units.set(slot,{
          index:strikes.length, power:visiblePower(card), defense:visibleDefense(card),
          pierce:hasKeyword(card,"penetrate") ? visibleCritical(card) : 0,
          immune:hasKeyword(card,"singleAttackCannotBeNullified"),
          soul:canUseSoulguard(card)
        });
        strikes.push(count);
      }
      return units.get(slot);
    });
    if (target !== "fighter" && !walls[target]) {
      const card = foe.field[target];
      if (!card) return null;
      walls[target] = {defense:visibleDefense(card), counter:hasKeyword(card,"counterattack") ? visiblePower(card) : -1};
      guards[target] = canUseSoulguard(card) ? card.soul.length : 0;
    }
    moves.push({
      action,target,attackers,immune:attackers.length === 1 && attackers[0].immune,
      power:attackers.reduce((sum,a) => sum+a.power,0),
      damage:target === "fighter" ? aiFighterDamage(1-seat,group) :
        target === "center" ? attackers.reduce((sum,a) => sum+a.pierce,0) : 0
    });
  }
  if (!moves.length) return null;
  // センター消滅後にだけ解禁する仮の単騎攻撃。実際に実行するのは列挙済みの初手だけ。
  if (walls.center) {
    for (const [slot,a] of units) {
      if (moves.some(m => m.target === "fighter" && m.attackers.length === 1 && m.attackers[0] === a)) continue;
      if (!canAttackTargetValue(slot,"fighter")) continue;
      const damage = aiFighterDamage(1-seat,[slot]);
      if (damage > 0) moves.push({target:"fighter",attackers:[a],immune:a.immune,damage});
    }
  }
  // 盾の有無は確定させない。公開された使用例と手札枚数から分岐の重みだけを決める。
  const hand = foe.hand.length;
  const seen = hand && foe.drop.some(c => !isFaceHiddenCard(c) && aiAbilityNullifiesAttack(c));
  const risk = hand ? Math.min(0.55,0.1+0.07*hand+(seen ? 0.12 : 0)) : 0;
  const priority = m => (m.action === prior ? 1000 : 0) + (m.action?.score ?? 8+m.damage);
  moves.sort((a,b) => priority(b)-priority(a));
  let nodes = 0, choice = null;
  function search(life, remaining, souls, depth, shield) {
    if (life <= 0) return {open:1000+depth*10,guarded:1000+depth*10};
    if (!depth) return {open:0,guarded:0};
    let openBest = 0, guardedBest = 0, width = 0;
    for (const m of moves) {
      const wall = walls[m.target];
      if (!m.action && souls.center !== -1) continue;
      if (wall && (souls[m.target] < 0 || m.power < wall.defense)) continue;
      if (m.attackers.some(a => !remaining[a.index])) continue;
      if (++width > 6) break;
      nodes++;
      const spent = remaining.slice();
      for (const a of m.attackers) spent[a.index]--;
      const blocked = shield && !m.immune ? search(life,spent,souls,depth-1,false).open : Infinity;
      let next = souls, gain = 0;
      if (wall) {
        next = {...souls,[m.target]:souls[m.target]-1};
        gain = next[m.target] < 0 ? 14 : 5;
        if (next[m.target] >= 0) {
          const lost = m.attackers.find(a => !a.soul && wall.counter >= a.defense);
          if (lost) {
            spent[lost.index] = 0;
            gain -= 14;
          }
        }
      }
      gain += Math.min(life,m.damage)*10;
      const hit = search(life-m.damage,spent,next,depth-1,shield);
      // 勝てる手順同士では決着の早さを優先し、余分な破壊には加点しない。
      const addGain = value => value >= 1000 ? value : Math.min(500,value+gain);
      const open = addGain(hit.open);
      // 相手は今止めるか次に残すかを選べる。初手を選ぶ前にはどちらの手札か分からない。
      const guarded = Math.min(blocked,addGain(hit.guarded));
      if (depth === 3) {
        const score = open*(1-risk)+guarded*risk;
        if (!choice || score > choice.score) choice = {action:m.action,score,open,guarded};
      }
      openBest = Math.max(openBest,open);
      guardedBest = Math.max(guardedBest,guarded);
    }
    return {open:openBest,guarded:guardedBest};
  }
  search(foe.life,strikes,guards,3,risk > 0);
  // 決着が見えない局面では誘発・起動能力等を含む従来の評価を優先する。
  return choice && { ...choice, action:choice.open >= 1000 ? choice.action : prior, risk,nodes };
}


// 単騎と連携で同じ攻撃者を二重計上しない。今通せる攻撃の中で致死になる順を探す。
function expertBaselineAttack(seat, actions) {
  const p = state.players[seat];
  const life = state.players[1-seat].life;
  const slots = new Map();
  for (const [zone,card] of Object.entries({...p.field,flag:p.flag})) {
    if (card) slots.set(card.instanceId,{owner:seat,zone,card});
  }
  const hits = [];
  for (const action of actions) {
    if (action.score <= 0 || !action.key.endsWith(":fighter")) continue;
    const group = action.key.split(":")[1].split("+").map(id => slots.get(id));
    if (!group.every(Boolean)) continue;
    const damage = aiFighterDamage(1-seat,group);
    if (damage > 0) hits.push({action,group,damage});
  }
  hits.sort((a,b) => b.damage-a.damage);
  for (const hit of hits.slice(0,10)) {
    if (hit.damage >= life) return hit.action;
    if (state.turnCount === 1) break;
    for (const next of hits.slice(0,10)) {
      if (next.group.some(s => hit.group.includes(s))) continue;
      if (hit.damage + next.damage >= life) return hit.action;
    }
  }
  return aiPickBestAction(actions);
}

// 宣言済みの札と公開盤面だけで無効化の価値を見積もる。手札の別能力は
// usePendingActionCounterCard が実行する先頭の能力以外を候補にしない。
function expertCanNullify(ability, seat, card) {
  const cancels = effects => effects?.some(e => e.op === "nullifyPendingAction");
  return cancels(ability.effects) || cancels(ability.script) ||
    ability.script?.some(step => step.op === "chooseBranch" && step.options?.some(option =>
      cancels(option.script) && (!option.condition || checkCondition(option.condition,seat,{owner:seat,card,ability}))));
}

function expertActionThreat(action, seat) {
  const {card,kind,ability} = action;
  if (kind === "impact" || card.type === "impactMonster") return 12;
  if (kind === "call") {
    const entry = (card.abilities || []).filter(a => {
      if (a.event !== "enter") return false;
      // 登場前に確認できる場の条件だけを見る。相手の手札・山札の内容は参照しない。
      const blocked = a.conditions?.some(c => c.op === "ownFieldCardExists" &&
        !checkCondition(c,action.owner,{card,owner:action.owner}) && !matchesCardFilter(card,c.filter || {}));
      if (blocked) return false;
      if (a.target?.type === "fieldCard" && a.target.controller === "opponent") {
        return Object.values(state.players[seat].field).some(c => c && matchesCardFilter(c,a.target.filter || {}));
      }
      return true;
    });
    return (card.critical || 0) + Math.max(0,...entry.map(aiAbilityPayoff)) +
      (card.keywords?.includes("doubleAttack") ? 3 : 0);
  }
  if (kind === "setSpell") return 5;
  const effects = ability?.effects || [];
  if (effects.some(e => e.op === "dealDamage" && e.player === "opponent" &&
      e.amount >= state.players[seat].life)) return 12;
  const draw = effects.find(e => e.op === "draw");
  return aiAbilityPayoff(ability) + (draw?.amount >= 2 ? 3 : 0);
}

function expertActionCounter(counters,seat,action) {
  if (!action.card || action.owner !== 1-seat || action.responder !== seat || action.nullified ||
      action.counterUsed?.[seat] || !counters.length) return null;
  if (cardCannotBeNullified(action.card,action.owner) || grantedNullifyImmunity(action.card,action.owner) ||
      (action.kind === "ability" && action.ability?.cannotBeNullified)) return null;
  const threat = expertActionThreat(action,seat);
  if (threat < 3) return null;
  const p = state.players[seat];
  let best = null;
  let lowest = Infinity;
  for (const counter of counters) {
    const {type,zone,card} = counter;
    if (type !== "hand" && type !== "field") continue;
    if (type === "hand" && !aiCardUsesOps(card,["nullifyPendingAction"])) continue;
    const selected = {source:type,owner:seat,zone,instanceId:card.instanceId};
    aiWithSelected(selected, () => {
      const abilities = type === "hand" ? [findUsableHandAbility(card,{counterOnly:true})] :
        findUsableFieldAbilities(card,seat).filter(isCounterAbility);
      for (const a of abilities) {
        if (!a || !expertCanNullify(a,seat,card) || !aiCanPayAbilityCost(p,card,a)) continue;
        const cost = adjustedAbilityCostSteps(p,card,a);
        const life = cost.filter(c => c.op === "payLife").reduce((n,c) => n + (c.amount || 1),0);
        if (life >= p.life) continue;
        const price = expertGaugeCost(cost) + life * (p.life <= 4 ? 3 : 1) +
          (cost.some(c => c.op === "discardHand") ? 2 : 0) + (a.limit?.scope === "fight" ? 2 : 0);
        if (price >= lowest || price > threat) continue;
        if (price >= 2 && threat <= 3 && p.life > 4 && p.gauge.length <= 2) continue;
        lowest = price;
        best = {...counter,expertAbility:a};
      }
    });
  }
  return best;
}

// 次のチャージ1回で届く展開を手札から探す。次に引く札や相手の非公開情報には依存しない。
function expertSetupPlan(seat) {
  const p = state.players[seat];
  if (p.life <= 3 || p.hand.length < 2 || state.players[1-seat].life <= 3) return null;
  const incoming = Object.values(state.players[1-seat].field).reduce((sum,c) =>
    sum + (c && ["monster","item"].includes(effectiveCardType(c)) ? visibleCritical(c) : 0),0);
  if (!p.field.center && (incoming >= p.life || (incoming >= 3 && !p.hand.some(aiAbilityNullifiesAttack)))) return null;
  const plan = expertProfile(seat);
  for (const card of p.hand) {
    const item = card.type === "item";
    if (!item && (card.type !== "monster" || card.cannotCallNormally || card.callStack)) continue;
    const costs = item ? card.costs?.equip : card.costs?.call;
    const gauge = expertGaugeCost(costs);
    if (gauge !== p.gauge.length + 1 || gauge < 2) continue;
    if (item && card.allowExtraItemEquip && !p.field.item && card.equipConditions?.some(c =>
        c.op === "cardCount" && c.controller === "self" && c.pile === "field" &&
        c.filter?.cardType === "monster" && c.cmp === "lte" && c.amount === 0) && !fieldZones.some(z => p.field[z])) {
      return {card,empty:true};
    }
    if (costs.some(c => c.op === "putDropToSoul" && (c.min ?? c.amount ?? 1) >
        p.drop.filter(other => matchesCardFilter(other,c.filter || {},{owner:seat})).length)) continue;
    if (item || effectiveSizeSafe(card) > fieldSizeLimit(p) - getFieldSize(p) ||
        !fieldZones.some(z => !p.field[z] && !isCallZoneBlocked(seat,card,z))) continue;
    const partner = p.hand.find(other => other !== card &&
      plan.get(other.id)?.roles.has("moveSelfToTargetSoul") && plan.get(other.id)?.partners.has(card.id));
    const reward = card.abilities?.some(expertMassRest) && p.hand.find(c => c !== card && expertDiscardReward(seat,c));
    if (!partner && !reward) continue;
    // 攻撃参加できる札がなく、待つ間に守れないなら現在の展開を優先する。
    const guarded = p.field.center || p.hand.some(aiAbilityNullifiesAttack);
    if (state.phase === "main" && !guarded && !p.field.item &&
        !fieldZones.some(z => p.field[z]) && incoming > 0) continue;
    return {card,partner:partner || reward};
  }
  return null;
}

// 相手のドロップと設置から魔法の使用実績を確認。見えていない手札は参照しない。
function expertCounterReserve(seat) {
  const p = state.players[seat];
  if (!p.gauge.length || !p.hand.length || !fieldZones.some(z => p.field[z])) return 0;
  const enemy = state.players[1-seat];
  if (!setZones.some(z => enemy.field[z]) && enemy.drop.filter(c => c.type === "spell").length < 2) return 0;
  const plan = expertProfile(seat);
  let reserve = Infinity;
  for (const card of p.hand) {
    if (card.type !== "spell" || !plan.get(card.id)?.roles.has("nullifyPendingAction")) continue;
    for (const a of card.abilities || []) {
      if (!isCounterAbility(a) || a.fromSoulOnly || a.fromFieldOnly ||
          a.conditions?.some(c => c.op === "pendingActionKind" && c.kind === "call")) continue;
      const cost = expertGaugeCost(a.cost || card.costs?.cast);
      if (cost > 0 && cost <= p.gauge.length) reserve = Math.min(reserve,cost);
    }
  }
  return Number.isFinite(reserve) ? reserve : 0;
}
