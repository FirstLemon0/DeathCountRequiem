// ==========================================================================
// buddyfight モジュール 14 — トリガー能力・効果スクリプトエンジン
// 旧 app.js L6487-8025 由来。全モジュールはグローバルスコープを共有し、
// HTML で番号順に <script> 読み込みする（連結すると旧 app.js とバイト等価）。
// ==========================================================================
// triggerZones に "drop" だけを持つ（"field" を含まない）／fromDropZone の誘発能力＝ドロップでのみ誘発する。
function isDropOnlyTriggeredAbility(ability) {
  if (!ability || ability.kind !== "triggered") {
    return false;
  }
  if (Array.isArray(ability.triggerZones) && ability.triggerZones.length > 0) {
    return !ability.triggerZones.includes("field");
  }
  return Boolean(ability.fromDropZone);
}

// pt-fix-c T7-8: selectCards の既定案内文。min=0 で「0枚選んでください」と出ていた。
function defaultSelectLead(min, max, candidateCount) {
  const upper = Number.isFinite(max) ? Math.min(max, candidateCount) : candidateCount;
  if (!(min > 0)) {
    return `${upper}枚まで選んでください（選ばなくてもかまいません）。`;
  }
  if (upper > min) {
    return `${min}～${upper}枚選んでください。`;
  }
  return `${min}枚選んでください。`;
}

async function runTriggeredAbilities(card, event, baseContext = {}) {
  // 能力無効化(凍てつく星辰)されたカードの誘発能力は発動しない。ただし「この能力は無効化されない」
  // (ability.cannotBeNullified＝その1能力だけの保護)を持つ印字誘発だけは残す。既存カードは未所持＝従来どおり return。
  const abilitiesNullified = isAbilitiesNullified(card);
  if (abilitiesNullified && !(card.abilities || []).some((a) => a?.cannotBeNullified)) {
    return;
  }
  let triggeredAbilities = abilitiesNullified
    ? (card.abilities || []).filter((ability) => ability.kind === "triggered" && ability.event === event && ability.cannotBeNullified)
    : [
    ...(card.abilities || []).filter((ability) => ability.kind === "triggered" && ability.event === event),
    // E-PR11(PR/0389 「Brave Soul Fight！」): grantTemporaryTriggeredAbilitySelected で当ターン付与された
    // 一時トリガー能力(card.grantedTempAbilities)も、印字 abilities と同様に走査する。付与情報は素の DSL
    // オブジェクト（クロージャ無し）で state 内カードインスタンスに常駐＝room-store 復元/リプレイ/engine-host の
    // state 直列化だけで往復する。掃除は clearTurnModifiers(src/11・ターン終了/場外)と
    // resetLeftFieldCardState(src/08・離場)が turnKeywords と同寿命で行う。既存カードは grantedTempAbilities 未設定
    // ＝この spread は常に空＝挙動バイト不変（後方互換）。
    ...(card.grantedTempAbilities || []).filter((ability) => ability.kind === "triggered" && ability.event === event),
    // ソウルカードの triggered soulAbilities も、乗っているホスト(card)のイベントで発火（星合体 竜装機 0102 等）。
    ...(card.soul || []).flatMap((soulCard) =>
      (soulCard.soulAbilities || [])
        .filter((ability) => ability.kind === "triggered" && ability.event === event)
        .map((ability) => ({ ...ability, __fromSoul: soulCard })),
    ),
    // inheritSoulAbilities: ホストが「ソウルにあるカードの能力を得る」。{label}=EB03 爆雷継承（label一致 triggered）／
    // {filter}=D-BT04 ジェムクローン E1（filter一致ソウル札の triggered 全event）。ソウル札の通常 abilities(kind:triggered)
    // を、このイベントでホストの誘発として合流させる。
    ...inheritedSoulAbilitiesFor(card, event),
  ];
  // ドロップゾーン走査などで、opt-in した能力だけに絞る（runPhaseStartTriggers から指定）。
  if (typeof baseContext.__abilityFilter === "function") {
    triggeredAbilities = triggeredAbilities.filter(baseContext.__abilityFilter);
  }
  // pt-fix-c T7-1: ドロップでのみ誘発する能力（triggerZones:["drop"] / fromDropZone。ドーン伯爵「このカードが
  // ドロップゾーンにあるなら」・炎竜 バーン等）は、ドロップ以外（場・ソウル等）から配送された事象では誘発しない。
  // 以前は場の走査（runPhaseStartTriggers/runAllyEnterTriggers 等）がこれらを素通しし、場から発動していた。
  if (baseContext.zone !== "drop") {
    triggeredAbilities = triggeredAbilities.filter((ability) => !isDropOnlyTriggeredAbility(ability));
  }
  for (const ability of triggeredAbilities) {
    // 対抗窓改修(独立レビュー M1): 1つの自動能力を「選ぶ→窓→解決」している間は待機キューを流さない
    // （窓で使った【対抗】が起こした誘発は、この能力の解決後に待機キューから解決＝④2.2.3→2.3 の順）。
    triggerResolutionHold += 1;
    try {
      const owner = baseContext.owner ?? findFieldCardSlot(card)?.owner;
      if (owner === undefined || owner === null) {
        continue;
      }
      const context = {
        ...baseContext,
        card,
        ability,
        soulSourceCard: ability.__fromSoul || baseContext.soulSourceCard,
        player: state.players[owner],
        owner,
        zone: baseContext.zone ?? findFieldCardSlot(card)?.zone,
        __oncePerEvent: undefined, // audit2: 配信ガード用の Set は能力本体の context へ持ち込まない
        __validateStoredTarget: undefined,
      };
      // T4: 登場時の事前指定対象（コール宣言時の効果対象欄）は、この能力自身の対象指定に合う時だけ使う。
      // 合わない（相手の場のモンスターを対象とする能力に自分のカード等）なら破棄して下の通常の選択に任せる。
      // 対象指定を持たない能力には事前指定を渡さない（無関係な能力へ漏れない）。
      if (baseContext.__validateStoredTarget && context.target && !context.target.__fromEvent) {
        const storedTargetValid =
          ability.target && targetMatchesSpec(context.target, ability.target, owner, { card, ability });
        if (!storedTargetValid) {
          context.target = null;
        }
      }
      if (
        ability.target &&
        !context.target &&
        !ability.allowMissingTarget &&
        targetCandidatesFromSpecForOwner(ability.target, owner, { card, ability }).length === 0
      ) {
        continue;
      }
      // audit2(b055-2): 同じ1つのイベント（連携攻撃のダメージ1回等）を複数の経路で配る呼び出し側が、Set を
      // __oncePerEvent に渡すと、同一カードの同一能力（damageEventKey 指定時はそのキーを共有する能力群）の発動を1回に限る。
      // 未指定の呼び出しは従来どおり（後方互換）。
      const onceKey =
        baseContext.__oncePerEvent instanceof Set
          ? `${card.instanceId ?? card.id}:${ability.__fromSoul?.instanceId ?? ""}:${ability.damageEventKey || ability.id}`
          : null;
      if (onceKey && baseContext.__oncePerEvent.has(onceKey)) {
        continue;
      }
      if (isAbilityLimitUsed(owner, card, ability) || !checkAbilityConditions(ability, owner, context)) {
        continue;
      }
      if (onceKey) {
        baseContext.__oncePerEvent.add(onceKey);
      }
      // 監査 rule-continuous-5: ifConditions＝「〜した時、XならY」の X（解決時に参照する状態条件）。誘発条件
      // （conditions）と違い、不成立でも能力は発動しており「１ターンに１回」を消費する（ver2.05 ④「１ターンに１回」
      // Q2/A2: フレアファング・ドラゴンの“フレアギフト”は《太陽竜》の有無に関わらず最初のコールで発動済み）。
      // 不成立なら記帳だけしてコスト・本体を解決しない。ifConditions 未指定の既存能力は素通り（後方互換）。
      if (ability.ifConditions?.length && !checkCardConditions(ability.ifConditions, owner, context)) {
        markAbilityLimit(owner, card, ability);
        addLog(`${card.name}の能力は発動しましたが、条件を満たしていないため効果は解決されませんでした。`);
        continue;
      }
      const player = state.players[owner];
      const costContext = {
        sourceCard: card,
        selectedCard: card,
        allowInteractiveSelection: true,
      };
      // 誘発能力コストも adjustedCostSteps を通す（costReduction/reduceByFieldCount の適用を統一）。
      const triggeredCostSteps = adjustedCostSteps(player, card, abilityCostPurpose(ability), ability.cost || []);
      // R5: selectBeforeCost の誘発は、先頭の選択に候補が無ければ（選べるカードが無ければ）コストを提示せず何も起きない。
      if (ability.selectBeforeCost && !canSatisfyLeadingSelection(card, ability, owner, context)) {
        addLog(`${card.name}の能力は選べるカードがないため、コストを払えません。`);
        continue;
      }
      const canPay = canPayStructuredCost(player, triggeredCostSteps, costContext);
      if (!canPay.ok) {
        if (!ability.optional) {
          addLog(canPay.reason);
        }
        continue;
      }
      if (!(await shouldUseOptionalAbility(card, ability, owner))) {
        addLog(`${card.name}の任意能力を使いませんでした。`);
        continue;
      }
      if (ability.target && (!context.target || context.target.__fromEvent) && !Array.isArray(ability.script)) {
        // T2（オーナー裁定 2026-10-14）: 強制の誘発は対象選択をキャンセルできない（候補があれば必ず選ぶ）。
        // 任意（optional）の誘発だけ、キャンセル＝「使わない」（コスト・使用回数とも未消費）。キャンセルを「対象なし」と
        // 混同して allowMissingTarget の後段（コスト支払い等）へ進めない（ガイグレンダー４号）。
        const targetChoice = await chooseAbilityTargetDetailed(card, ability, owner, {
          allowCancel: Boolean(ability.optional),
        });
        if (targetChoice.cancelled) {
          addLog(`${card.name}の任意能力を使いませんでした。`);
          continue;
        }
        context.target = targetChoice.target;
        if (!context.target && !ability.allowMissingTarget && !ability.target?.allowMissingTarget) {
          addLog(`${card.name}の対象が選ばれなかったため、能力を解決しませんでした。`);
          continue;
        }
      }
      const payment = await payStructuredCostWithSelection(player, triggeredCostSteps, costContext);
      if (!payment.ok) {
        addLog(ability.optional ? `${card.name}の任意能力を使いませんでした。` : payment.reason);
        continue;
      }
      context.player = player;
      // 発動回数制限は「発動時」に消費する（本体解決の前）。コスト支払い済みでこの能力は確定発動なので、
      // ここで印字するのが「この能力は1ターンに1回だけ発動する」の正しいタイミング。かつ本体解決中に
      // 同一イベントが同期再発火する効果（爆雷連鎖: dealDamage→opponentDamagedByBakurai 等）でも、
      // markAbilityLimit を本体後に置くと再入時に isAbilityLimitUsed がまだ false で無限再発火→ヒープOOM。
      // 発動時に印字しておけば再入は isAbilityLimitUsed=true で弾かれ、規則通り1回で打ち切られる。
      markAbilityLimit(owner, card, ability);
      // 対抗窓改修(rule-counter-1): ④2.2 自動能力を選んでいないファイターに【対抗】タイミング（②Q1）。
      // 相手が今使える【対抗】を持つ時だけ窓を開く（持たなければ await も挟まない＝従来と同じ流れ・テンポ）。
      const counterOptions = triggerCounterWindowOptions(owner);
      if (counterOptions) {
        const activationSlotRaw = findFieldCardSlot(card);
        const activationSlot =
          activationSlotRaw && activationSlotRaw.owner === owner ? { owner, zone: activationSlotRaw.zone } : null;
        const windowResult = await runCounterWindowFor(1 - owner, counterOptions, {
          kind: "trigger",
          sourceName: card.name,
          sourceInstanceId: card.instanceId || null,
          sourceOwner: owner,
          abilityLabel: ability.label || "",
        });
        if (state.winner) {
          continue;
        }
        // 窓で使われた【対抗】がこのカードの能力を無効化していたら、待機していた能力は解決されない
        // （無効化フラグを直接見る。独立レビュー L4: コストも移動も無い対抗の無効化を取りこぼさない）。
        if (isAbilitiesNullified(card) && !ability.cannotBeNullified) {
          addLog(`${card.name}の能力は無効化されたため、解決されませんでした。`);
          continue;
        }
        // 独立レビュー H2: 窓の間に発生源が場を離れていたら（同じ場所・同じ instanceId に居ない）、『このカード』は
        // 場に存在しない。能力は解決するが、場の『このカード』を参照する部分は不発（$self は場所を持たない）にし、
        // 解決後に場外の札に残った一時状態・ソウルを★ルール処理★で片付ける（ソウルはドロップへ）。
        // 離場を前提とする誘発（破壊された時等）は選んだ時点で既に場外＝activationSlot が無いので対象外。
        if (activationSlot && !counterWindowSourceStillAt(card, activationSlot)) {
          addLog(`${card.name}は場を離れたため、『このカード』を参照する効果は解決されません。`);
          context.zone = null;
          context.sourceLeftField = true;
          await executeAbilityBody(context);
          cleanupOffFieldTriggerSource(card, activationSlot.owner);
          continue;
        }
      }
      await executeAbilityBody(context);
    } finally {
      triggerResolutionHold = Math.max(0, triggerResolutionHold - 1);
      if (triggerResolutionHold === 0 && typeof kickTriggerDriver === "function") {
        kickTriggerDriver();
      }
    }
    }
}

// 対抗窓改修(独立レビュー M1): 自動能力1つの「選ぶ→窓→解決」中の深さ（待機キューのドライバはこれが 0 の時だけ回る）。
let triggerResolutionHold = 0;

// H2: 発生源が選んだ時点の場所（owner/zone）に同じ instanceId で残っているか。
function counterWindowSourceStillAt(card, slot) {
  return state.players[slot.owner]?.field?.[slot.zone]?.instanceId === card.instanceId;
}

// H2: 窓の間に場を離れた発生源の後始末（★ルール処理★）。場に戻っていなければ一時状態を消し、ソウルはドロップへ。
function cleanupOffFieldTriggerSource(card, owner) {
  if (findFieldCardSlot(card)) {
    return; // 解決中に場へ戻った（別の場所へ移動した）なら触らない
  }
  if ((card.soul || []).length > 0) {
    state.players[owner].drop.push(...card.soul);
    card.soul = [];
    reconcileFaceDownSoulDrops();
  }
  resetLeftFieldCardState(card);
}

// E1(D-BT04/0006 フェイク・ヒーラー・0115 オリジン・ブレイカー): inheritSoulAbilities:{filter} モード。
// ソウル札のうち filter 一致カード（ジェムクローンなら {cardType:"impactMonster", nameNotIncludes:"ジェムクローン"}）を返す。
// host が能力無効化されていれば空＝継承停止（label モードと同じゲート）。filter モード共通のソウル札選別で、
// triggered(src/14)・continuous(src/05 stats 集計)・keywords(src/18 hasKeyword) の3面から呼ぶ。
// label モード（EB03 爆雷継承）とは独立の新分岐＝既存 label 挙動は1ビットも変えない。
function inheritedFilterSoulCards(card) {
  const filter = card?.inheritSoulAbilities?.filter;
  if (!filter || !(card.soul || []).length || isAbilitiesNullified(card)) {
    return [];
  }
  return (card.soul || []).filter((soulCard) => matchesCardFilter(soulCard, filter));
}

// inheritSoulAbilities を持つホスト card について、ソウル札の通常 abilities のうち kind:triggered・event一致で
// ホスト誘発として合流する配列を返す。2モード:
//   - {label}（EB03 爆雷継承 0004/0012/0013/0017/0061）: label 一致の triggered のみ。
//   - {filter}（D-BT04 ジェムクローン E1）: filter 一致ソウル札の triggered 全 event（label 無視）。
// limit はソウル札インスタンス単位で管理（__fromSoul により markAbilityLimit/isAbilityLimitUsed が識別）。
function inheritedSoulAbilitiesFor(card, event) {
  const inherit = card?.inheritSoulAbilities;
  if (!inherit || !(card.soul || []).length || isAbilitiesNullified(card)) {
    return [];
  }
  // E-XB65(X2-BT01/0001 完全竜化 竜牙王): 継承能力の limit を親（ホスト）側で差し替える最小フック。
  // 竜牙王は「このカードのソウルの『大逆天』を得て、君はこのファイト中に2回、『大逆天』を使える」＝ソウル側の印字
  // 大逆天は count 無し（＝normalizedAbilityLimit のキーワード導出で fight/greatReversal・実質1回）だが、ホストが継承する
  // 分だけは E-XB61 の fight count:2 へ上書きしたい。limitOverride を指定すると継承コピー a に limit を付与し、
  // normalizedAbilityLimit(ability) が ability.limit を最優先で読む（キーワード導出より前）ため回数上限が差し替わる。
  // 未指定（既存の inheritSoulAbilities 全カード）は limit を付けず＝従来どおりキーワード/印字 limit のまま＝挙動不変。
  const withOverride = (a) =>
    inherit.limitOverride ? { ...a, __fromSoul: a.__fromSoul, limit: inherit.limitOverride } : a;
  if (inherit.label) {
    return (card.soul || []).flatMap((soulCard) =>
      (soulCard.abilities || [])
        .filter((a) => a.kind === "triggered" && a.event === event && a.label === inherit.label)
        .map((a) => withOverride({ ...a, __fromSoul: soulCard })),
    );
  }
  if (inherit.filter) {
    return inheritedFilterSoulCards(card).flatMap((soulCard) =>
      (soulCard.abilities || [])
        .filter((a) => a.kind === "triggered" && a.event === event)
        .map((a) => withOverride({ ...a, __fromSoul: soulCard })),
    );
  }
  return [];
}

// card（場札）が event に反応する誘発リスナーを持つか。card自身/ソウルのsoulAbilities/爆雷継承を考慮。
// queue*Triggers の hasListener 早期リターンで使う（inheritSoulAbilities 持ちホストを取りこぼさないため）。
function cardHasTriggeredListener(card, event) {
  if (!card) {
    return false;
  }
  if ((card.abilities || []).some((a) => a.kind === "triggered" && a.event === event)) {
    return true;
  }
  if ((card.soul || []).some((s) => (s.soulAbilities || []).some((a) => a.kind === "triggered" && a.event === event))) {
    return true;
  }
  return inheritedSoulAbilitiesFor(card, event).length > 0;
}

async function chooseAbilityTarget(card, ability, owner, options = {}) {
  return (await chooseAbilityTargetDetailed(card, ability, owner, options)).target;
}

// 対象選択の結果を「選んだ／キャンセルした／候補が無い」で区別して返す（オーナー裁定 2026-10-14・T2）。
// allowMissingTarget 付き能力でも、キャンセルは「対象なしで続行」ではなく宣言の取りやめ（＝コスト未払いのまま
// 使用前へ戻す）。候補0件だけが「対象なしで後段を解決」へ進める。options.allowCancel:false は解決中の強制選択。
async function chooseAbilityTargetDetailed(card, ability, owner, options = {}) {
  const candidates = targetCandidatesFromSpecForOwner(ability.target, owner, { card, ability });
  if (candidates.length === 0) {
    return { target: null, cancelled: false, noCandidates: true };
  }
  // R1(2026-10-09 オーナー裁定): target.upTo:true＝「〜１枚までを」＝0枚（選ばない）も選べる。選ばなければ対象なしで
  // 後続を解決する（能力直下 allowMissingTarget:true と併用する）。CPU: 相手側を含む対象は hostile（相手のカードを選び、
  // 自分のカードしか無ければ選ばない）、自分側だけの対象は friendly。upTo 無しは従来どおり1枚必須（purpose 未指定）。
  const upTo = Boolean(ability.target?.upTo);
  const selected = await chooseCardEntries(candidates, {
    // ローカルCPUの対象評価専用。サーバの問い合わせには付与しない。
    ...(typeof isAiSeat === "function" && isAiSeat(owner) ? { aiTargetEffects: ability.effects } : {}),
    title: `${card.name}の対象`,
    lead: upTo ? "効果の対象にするカードを選んでください（選ばなくてもよい）。" : "効果の対象にするカードを選んでください。",
    min: upTo ? 0 : 1,
    max: 1,
    forceDialog: true,
    ...(upTo ? { purpose: (ability.target?.controller || "any") === "self" ? "friendly" : "hostile" } : {}),
    // 権威サーバ: 能力主体の席へ往復させる（未指定だと inferPromptSeat 任せで
    // 相手誘発・攻撃側誘発の選択が誤配送＝候補名漏れの恐れ）。
    promptSeat: owner,
    // 誤爆防止（ユーザー方針）: 対象選択はキャンセルできる。起動能力ではコスト支払い前に対象を選ぶため
    // （useFieldAbilityAction の targetForAbilityUse）、ここでのキャンセルはコストも使用回数も消費しない
    // ＝完全に「使用前」へ戻る。誘発能力は任意（optional）の時だけキャンセル＝「使わない」にできる（呼び出し側が指定）。
    // 解決中（他の効果の途中）の対象選択は options.allowCancel:false で強制。
    allowCancel: upTo ? true : options.allowCancel !== false,
  });
  const target = selected?.[0];
  if (!target) {
    // upTo（0枚可）の取り消しは「選ばない」と同じ＝対象なしで続行。
    return { target: null, cancelled: selected === null && !upTo, noCandidates: false };
  }
  return { target: { owner: target.owner, zone: target.zone, card: target.card }, cancelled: false, noCandidates: false };
}

async function shouldUseOptionalAbility(card, ability, owner) {
  if (!ability.optional) {
    return true;
  }
  const selected = await chooseCardEntries(
    [
      {
        key: "use",
        card: {
          name: "使う",
          rules: [`${card.name}の任意能力を使います。`],
          attributes: [],
          keywords: [],
          costs: {},
        },
      },
      {
        key: "skip",
        card: {
          name: "使わない",
          rules: [`${card.name}の任意能力を使いません。`],
          attributes: [],
          keywords: [],
          costs: {},
        },
      },
    ],
    {
      title: `${card.name}の任意能力`,
      lead: "この能力を使いますか？",
      min: 1,
      max: 1,
      forceDialog: true,
      // 権威サーバ: 任意能力の発動可否は能力主体の席へ問う。
      promptSeat: owner,
      // 誤爆防止（ユーザー方針）: キャンセル＝「使わない」＝使用前のまま（コスト/使用回数とも未消費）。
    },
  );
  return selected?.[0]?.key === "use";
}

// E3: 実行中の能力本体の入れ子深さ（実行時のみの一時値。state には置かない＝部屋保存に乗らない）。
// 0 に戻った時点＝ある効果の解決が完全に終わった時点で、保留した多回攻撃スタンド(src/10)を処理する。
let abilityBodyDepth = 0;

async function executeAbilityBody(context) {
  abilityBodyDepth += 1;
  // pt-fix-c(b): 直前のコスト支払いで控えた「ドロップに置かれた時」誘発を待機キューへ（本体の解決後に解決）。
  if (typeof releaseHeldCostDropTriggers === "function") {
    releaseHeldCostDropTriggers();
  }
  try {
    return await executeAbilityBodyCore(context);
  } finally {
    abilityBodyDepth = Math.max(0, abilityBodyDepth - 1);
    if (abilityBodyDepth === 0) {
      flushDeferredMultiAttackStands();
      // 対抗窓改修(rule-counter-8): 本体解決中に待機状態になった誘発を、解決し終えたこの静止点から解決する。
      if (typeof kickTriggerDriver === "function") {
        kickTriggerDriver();
      }
    }
  }
}

async function executeAbilityBodyCore(context) {
  const ability = context.ability || {};
  if (Array.isArray(ability.script) && ability.script.length > 0) {
    return executeAbilityScript(ability.script, context);
  }
  const legacyScript = legacyAbilityScriptDefinition(ability.handler);
  if (legacyScript) {
    return executeAbilityScript(legacyScript, {
      ...context,
      ability: {
        ...ability,
        script: legacyScript,
      },
    });
  }
  const handler = ability.handler ? abilityHandlers[ability.handler] : null;
  if (ability.handler && !handler) {
    addLog(`未実装の効果ハンドラです: ${ability.handler}`);
    return false;
  }
  if (handler) {
    await handler(context);
    return true;
  }
  await executeAbilityEffects(ability.effects || [], context);
  return true;
}

// 盤面を一切変えない「選ぶだけ」の step（キャンセルで使用前に戻せるかの判定に使う）。
// これらだけが実行済みの状態で中断したなら、ゲーム状態は宣言直後と同じ＝使用回数を消費せず巻き戻してよい。
const PURE_SELECTION_SCRIPT_OPS = new Set(["selectCards", "selectZone"]);

// T2（オーナー裁定 2026-10-14）: 解決中に出る必須選択（min≥1）をキャンセル可能にしてよいか。
// キャンセルしてよいのは「宣言前まで完全に巻き戻せる」時だけ＝宣言でコストを払っておらず（カードの移動も無く）、
// この script がまだ盤面を変える step を1つも実行していない時。宣言側（useFieldAbilityAction/useHandAbilityAction）が
// pendingAction.selectionRollbackable を立て、resolvePendingAbility が context.__selectionRollbackable へ渡す。
// それ以外（魔法・必殺技・誘発・コストを払った起動・効果の途中）は強制選択（allowCancel:false）。
// 「〜てよい／〜まで」の任意（min 0）は各呼び出し側が従来どおり「選ばない」を許す。
function resolutionCancelAllowed(context) {
  return Boolean(context && context.__selectionRollbackable === true && context.__scriptProgressed !== true);
}

async function executeAbilityScript(script, context) {
  const scriptContext = {
    ...context,
    vars: {
      ...(context.vars || {}),
    },
  };
  recordDiagnosticEvent("effect_script", {
    stage: "start",
    card: compactCardForLog(context.card),
    abilityId: context.ability?.id || "",
    stepCount: script.length,
  });
  // 盤面を変える step を1つでも実行したか（キャンセル巻き戻しの可否判定）。入れ子の script（chooseBranch の分岐等）は
  // 外側の進捗を引き継ぐ（外側で既に盤面を変えていれば、内側の選択もキャンセル不可＝強制）。
  let progressed = context.__scriptProgressed === true;
  for (const [index, step] of script.entries()) {
    recordDiagnosticEvent("effect_script", {
      stage: "step",
      index,
      op: step.op,
      var: step.var || "",
      card: compactCardForLog(context.card),
      abilityId: context.ability?.id || "",
    });
    // CPU対戦(src/22): selectCards の用途推論（消費opの参照）用に現在位置を渡す。エンジン挙動には影響しない。
    scriptContext.__scriptSteps = script;
    scriptContext.__scriptIndex = index;
    scriptContext.__scriptProgressed = progressed; // resolutionCancelAllowed（解決中の選択のキャンセル可否）が参照
    const result = await executeAbilityScriptStep(step, scriptContext);
    if (result === false || result?.ok === false) {
      recordDiagnosticEvent("effect_script", {
        stage: "stopped",
        index,
        op: step.op,
        reason: result?.reason || "script_step_failed",
        card: compactCardForLog(context.card),
        abilityId: context.ability?.id || "",
      });
      context.vars = scriptContext.vars;
      if (scriptContext.cardMoved) context.cardMoved = true; // レビュー修正(D-BT01/0027/0034): script内の自己移動を外側へ伝播
      // 誤爆防止（ユーザー方針）: ここまでに盤面を変える step を1つも実行していない中断なら、
      // ゲーム状態は宣言直後と同じ＝呼び出し側が使用回数を消費せず「使用前」に戻せる。
      // 入れ子の script（chooseBranch 分岐等）が盤面を変えてから中断した進捗も外側へ持ち上げる。
      context.__abilityProgressed = progressed || scriptContext.__abilityProgressed === true;
      return false;
    }
    if (!PURE_SELECTION_SCRIPT_OPS.has(step.op)) {
      progressed = true; // 盤面を変えうる step を実行した＝以後の中断は巻き戻せない
    }
  }
  context.vars = scriptContext.vars;
  if (scriptContext.cardMoved) context.cardMoved = true; // レビュー修正(D-BT01/0027/0034): script内の自己移動を外側へ伝播
  recordDiagnosticEvent("effect_script", {
    stage: "complete",
    card: compactCardForLog(context.card),
    abilityId: context.ability?.id || "",
  });
  return true;
}

function canSatisfyAbilityScript(card, ability, owner, baseContext = {}) {
  // R5: selectBeforeCost の起動/手札/ソウル能力も、先頭の選択に候補が無ければ使えない（effects 先頭の強制 moveMatchingDropToHand を含む）。
  if (ability?.selectBeforeCost && !canSatisfyLeadingSelection(card, ability, owner, baseContext)) {
    return false;
  }
  const script = Array.isArray(ability?.script) && ability.script.length > 0
    ? ability.script
    : legacyAbilityScriptDefinition(ability?.handler);
  if (!Array.isArray(script) || script.length === 0) {
    return true;
  }
  const context = {
    ...baseContext,
    card,
    ability,
    player: state.players[owner],
    owner,
    vars: {},
  };
  return canSatisfyScriptSteps(script, context);
}

function canSatisfyScriptSteps(script, context) {
  return (script || []).every((step, index) => {
    if (step.op === "selectCards") {
      // E-XB6: from:"var" の候補は先行ステップの選択で実行時に確定する。事前充足チェックの時点では
      // 未確定（vars 空）なので楽観的に満たせる扱いにする（過小評価でアビリティが不発になるのを防ぐ）。
      if (step.from === "var") {
        return true;
      }
      const candidates = groupScriptCandidates(
        scriptCardSelectionCandidates(step, { ...context, __scriptSteps: script, __scriptIndex: index }),
        step,
      );
      const amount = step.amount ?? 1;
      const allowEmpty = Boolean(step.allowEmpty && candidates.length === 0);
      const min = allowEmpty ? 0 : step.min ?? (step.require === false ? 0 : amount);
      // clampMinToCandidates: 下限は候補数で切り下げる（候補不足でも「ある分だけ」選ぶ）＝事前充足も常に満たす。
      return step.clampMinToCandidates || candidates.length >= min;
    }
    return true;
  });
}

// R5(2026-10-09 オーナー裁定)「〜を選び、…を払ってよい。払ったら」: 選べるカードが無いならコストを払えない（何も起きない）。
// 能力フラグ selectBeforeCost:true（その原文の能力にだけ付けるオプトイン）を持つ能力の「先頭の選択」（script 先頭に連続する
// selectCards／先頭の強制 moveMatchingDropToHand）が今の局面で成立するかを、コスト提示・支払いの前に確かめる。
// 先頭以外の選択は前段の解決で候補が生まれ得るため見ない（偽陰性防止）。「払ってよい。払ったら、〜を手札に加える」のように
// 『選び』の無い原文は、対象が無くてもコストだけ払える（公式どおり）ので対象外＝フラグを付けない。
function canSatisfyLeadingSelection(card, ability, owner, baseContext = {}) {
  const steps = Array.isArray(ability?.script) && ability.script.length > 0 ? ability.script : ability?.effects || [];
  const context = { ...baseContext, card, ability, player: state.players[owner], owner, vars: {} };
  const leading = [];
  for (const step of steps) {
    if (step?.op !== "selectCards") {
      break;
    }
    leading.push(step);
  }
  if (leading.length > 0) {
    return canSatisfyScriptSteps(leading, context);
  }
  const first = steps[0];
  if (first?.op === "moveMatchingDropToHand" && !first.optional && state.players[owner]) {
    return state.players[owner].drop.some((dropCard) => matchesCardFilter(dropCard, first.filter || {}, { owner }));
  }
  return true;
}

async function executeAbilityScriptStep(step, context) {
  if (step.op === "selectCards") {
    return selectCardsForScript(step, context);
  }
  if (step.op === "moveSelected") {
    return moveSelectedForScript(step, context);
  }
  if (step.op === "moveSelectedGroup") {
    return moveSelectedGroupForScript(step, context);
  }
  if (step.op === "ifSelection") {
    return ifSelectionForScript(step, context);
  }
  if (step.op === "repeat") {
    return repeatForScript(step, context);
  }
  if (step.op === "ifTargetController") {
    return ifTargetControllerForScript(step, context);
  }
  if (step.op === "ifCondition") {
    return ifConditionForScript(step, context);
  }
  if (step.op === "chooseBranch") {
    return chooseBranchForScript(step, context);
  }
  if (step.op === "moveSelectedToDeckBottomOrdered") {
    return moveSelectedToDeckBottomOrderedForScript(step, context);
  }
  if (step.op === "moveSelectedToDeckTopOrdered") {
    return moveSelectedToDeckTopOrderedForScript(step, context);
  }
  if (step.op === "reorderTopOrdered") {
    return reorderTopOrderedForScript(step, context);
  }
  if (step.op === "revealedCardToVar") {
    return revealedCardToVarForScript(step, context);
  }
  if (step.op === "payCost") {
    return payCostForScript(step, context);
  }
  if (step.op === "payLifeChoose") {
    return payLifeChooseForScript(step, context);
  }
  if (step.op === "destroySelected") {
    return await destroySelectedForScript(step, context);
  }
  if (step.op === "grantKeywordSelected") {
    return grantKeywordSelectedForScript(step, context);
  }
  if (step.op === "grantTemporaryTriggeredAbilitySelected") {
    return grantTemporaryTriggeredAbilitySelectedForScript(step, context);
  }
  if (step.op === "grantTemporaryAttackResistanceSelected") {
    return grantTemporaryAttackResistanceSelectedForScript(step, context);
  }
  if (step.op === "gainTemporaryWorldFromVar") {
    return gainTemporaryWorldFromVarForScript(step, context);
  }
  if (step.op === "grantTemporaryDestroyImmunitySelected") {
    return grantTemporaryDestroyImmunitySelectedForScript(step, context);
  }
  if (step.op === "gainNameAsSelected") {
    return gainNameAsSelectedForScript(step, context);
  }
  if (step.op === "gainSelectedCardAbilitiesForTurn") {
    return gainSelectedCardAbilitiesForTurnForScript(step, context);
  }
  if (step.op === "eachPlayerConfirmBranch") {
    return eachPlayerConfirmBranchForScript(step, context);
  }
  if (step.op === "moveAllOwnFieldToDrop") {
    return moveAllOwnFieldToDropForScript(step, context);
  }
  if (step.op === "dealDamageBySelectedStatSum") {
    return dealDamageBySelectedStatSumForScript(step, context);
  }
  if (step.op === "setAttackRedirectThisTurn") {
    return setAttackRedirectThisTurnForScript(step, context);
  }
  if (step.op === "modifySelectedStats") {
    return modifySelectedStatsForScript(step, context);
  }
  if (step.op === "restSelected") {
    return restSelectedForScript(step, context);
  }
  if (step.op === "preventCardAttackThisTurn") {
    // 選択した var のモンスターを「そのターン中攻撃できない」状態にする（グレイプニルのソウルコール等）。
    // レストと違いスタンドしても解除されず、ターン終了(clearTurnModifiers)でのみ解除される。
    for (const entry of scriptSelection(step, context)) {
      if (entry.card) {
        entry.card.cannotAttackThisTurn = true;
        // 禁止の発生源名を記録（canDeclareAttack が ignoreAttackForbidden=「グレイプニル」等の無視対象だけを除外する）。
        entry.card.cannotAttackThisTurnSources ||= [];
        entry.card.cannotAttackThisTurnSources.push(step.source || context.card?.name || "不明");
      }
    }
    return true;
  }
  if (step.op === "putSelectedToGauge") {
    return putSelectedToGaugeForScript(step, context);
  }
  if (step.op === "dropSelectedSoul") {
    return dropSelectedSoulForScript(step, context);
  }
  if (step.op === "discardSelfSoul") {
    return discardSelfSoulForScript(step, context);
  }
  if (step.op === "moveSoulToDrop") {
    return moveSoulToDropForScript(step, context);
  }
  if (step.op === "payCardCostForSelection") {
    return payCardCostForScriptSelection(step, context);
  }
  if (step.op === "useSelectedCardAbility") {
    return useSelectedCardAbilityForScript(step, context);
  }
  if (step.op === "useSelectedCard") {
    return useSelectedCardForScript(step, context);
  }
  if (step.op === "equipSelectedAsItem") {
    return equipSelectedAsItemForScript(step, context);
  }
  if (step.op === "useTopDeckCardIfMatchesElseBottom") {
    return useTopDeckCardIfMatchesElseBottomForScript(step, context);
  }
  if (step.op === "selectZone") {
    return selectZoneForScript(step, context);
  }
  if (step.op === "callSelected") {
    return callSelectedForScript(step, context);
  }
  if (step.op === "opponentMayCallFromHand") {
    return opponentMayCallFromHandForScript(step, context);
  }
  if (step.op === "callSelfFromHand") {
    return callSelfFromHandForScript(step, context);
  }
  if (step.op === "callSelfFromSoul") {
    return callSelfFromSoulForScript(step, context);
  }
  if (step.op === "swapFieldPositions") {
    return swapFieldPositionsForScript(step, context);
  }
  if (step.op === "callTopDeckAsMonster") {
    return callTopDeckAsMonsterForScript(step, context);
  }
  if (step.op === "callSelectedAsMonster") {
    return callSelectedAsMonsterForScript(step, context);
  }
  if (step.op === "callSelectedToEmptyZones") {
    return callSelectedToEmptyZonesForScript(step, context);
  }
  if (step.op === "stackCallSelected") {
    return stackCallSelectedForScript(step, context);
  }
  if (step.op === "placeSelected") {
    return placeSelectedForScript(step, context);
  }
  if (step.op === "shuffleDeck") {
    return shuffleDeckForScript(step, context);
  }
  if (step.op === "declareCardName") {
    return declareCardNameForScript(step, context);
  }
  if (step.op === "standSelected") {
    return standSelectedForScript(step, context);
  }
  if (step.op === "ifSelectionMatches") {
    return ifSelectionMatchesForScript(step, context);
  }
  if (step.op === "moveSelectedToSelectedSoul") {
    return moveSelectedToSelectedSoulForScript(step, context);
  }
  if (step.op === "putTopDeckToSelectedSoul") {
    return putTopDeckToSelectedSoulForScript(step, context);
  }
  if (step.op === "lookTopSelectToSelectedSoulRestToBottom") {
    return lookTopSelectToSelectedSoulRestToBottomForScript(step, context);
  }
  if (step.op === "lookTopSelectToSelectedSoulRest") {
    return lookTopSelectToSelectedSoulRestForScript(step, context);
  }
  if (step.op === "searchDeckToSelectedSoul") {
    return searchDeckToSelectedSoulForScript(step, context);
  }
  if (step.op === "moveSoulToGauge") {
    return moveSoulToGaugeForScript(step, context);
  }
  if (step.op === "moveSelfToSelectedSoul") {
    return moveSelfToSelectedSoulForScript(step, context);
  }
  if (step.op === "putSelfToGauge") {
    return putSelfToGaugeForScript(step, context);
  }
  if (step.op === "stopUnlessMovedToDropMatches") {
    return stopUnlessMovedToDropMatchesForScript(step, context);
  }
  if (step.op === "log") {
    addLog(interpolateScriptMessage(step.message || "", context));
    return true;
  }
  if (isScriptEffectStep(step)) {
    const effectResult = await executeAbilityEffect(step, context);
    // effect op が明示的に不成立を返した場合（returnSelfToHand{require:true} 等）は script を打ち切る。
    if (effectResult?.ok === false) {
      return effectResult;
    }
    return true;
  }
  addLog(`未実装のscript命令です: ${step.op}`);
  return { ok: false, reason: `unknown_script_op:${step.op}` };
}

async function selectCardsForScript(step, context) {
  const rawCandidates = scriptCardSelectionCandidates(step, context);
  const candidates = groupScriptCandidates(rawCandidates, step);
  const amount = step.amount ?? 1;
  const allowEmpty = Boolean(step.allowEmpty && candidates.length === 0);
  let min = allowEmpty ? 0 : step.min ?? (step.require === false ? 0 : amount);
  let max = step.max ?? amount;
  if (step.maxByEmptyFieldZones) {
    max = Math.min(max, fieldZones.filter((zone) => !context.player.field[zone]).length);
  }
  if (step.maxFrom) {
    // 選択上限を amountFrom スペックで動的決定（0020: ドロップの“爆雷”数まで選ぶ）。
    max = resolveAmountFrom(step.maxFrom, context);
  }
  if (step.minFrom && !allowEmpty) {
    // 選択下限も amountFrom で動的決定（「対象のサイズの数値以上」払う等。H-BT04/0006）。
    min = resolveAmountFrom(step.minFrom, context);
    max = Math.max(max, min);
  }
  if (step.clampMinToCandidates) {
    // 「N枚分破壊する」型の強制選択: 下限 N を候補数で切り下げ、候補が N 未満でも not_enough_candidates に
    // せず「ある分だけ」強制で選ばせる（PR/0328・TD07/0001）。未指定＝従来どおり（後方互換）。
    min = Math.min(min, candidates.length);
  }
  if (max <= 0) {
    // 選択上限が0（maxFrom:buddyZoneCount が0 / maxByEmptyFieldZones が0 等）なら、候補が
    // 残っていても「0枚選択」として解決し、決定不能の選択ダイアログ（罠）を出さない。
    // allowEmpty:true と同じ扱い。min>0 の必須指定のみ require に従い不成立扱いにする。
    context.vars[step.var] = [];
    if (step.emptyMessage) {
      addLog(step.emptyMessage);
    }
    return min > 0 && step.require !== false ? { ok: false, reason: "no_selectable_slots" } : true;
  }
  recordDiagnosticEvent("effect_script", {
    stage: "select_candidates",
    op: step.op,
    var: step.var,
    from: step.from,
    candidateCount: candidates.length,
    candidates: candidates.map(compactChoiceForLog),
    card: compactCardForLog(context.card),
  });
  if (candidates.length < min) {
    context.vars[step.var] = [];
    addLog(step.emptyMessage || `${context.card.name}で選べるカードがありません。`);
    return step.require === false ? true : { ok: false, reason: "not_enough_candidates" };
  }
  if (allowEmpty) {
    context.vars[step.var] = [];
    if (step.emptyMessage) {
      addLog(step.emptyMessage);
    }
    return true;
  }
  // selectAll:true＝「〜全て」「AとBとC」型の強制一括適用。該当候補を全て（max まで）選び、選択プロンプトを出さない
  // （以前は任意の 0〜N 枚選択で、CPU は常に1枚しか選ばなかった）。未指定＝従来どおり（後方互換）。
  if (step.selectAll) {
    context.vars[step.var] = candidates.slice(0, Number.isFinite(max) ? max : candidates.length);
    return true;
  }
  // プレイテスト T8: 下限が候補数以上（「場のカード全て」等＝minFrom/maxFrom が候補数と一致）の選択は、
  // 選び方が1通りしかないので選択プロンプトを出さずに全候補を確定する（暗技 鬼哭啾啾の「全て」で
  // 決定するだけの選択が出ていた）。並べ替え・伏せ札の提示（shuffle/faceDown）は従来どおりプロンプトを出す。
  if (step.minFrom && candidates.length > 0 && min >= candidates.length && max >= candidates.length && !step.shuffle && !step.faceDown) {
    context.vars[step.var] = candidates.slice();
    return true;
  }
  // E-XB6(X-SS03/0012 カリスマジック): chooser:"opponent" は選択プロンプトを相手席へ往復させる
  // （opponentMayCallFromHandForScript の promptSeat=相手席と同じ配管・リプレイ/room 復元/権威サーバ決定的）。
  // 未指定＝従来どおり能力主体（context.owner）席＝完全後方互換。
  const chooserSeat = step.chooser === "opponent" ? 1 - context.owner : context.owner;
  // E-XB6: shuffle:true は候補を決定的(rng・shuffle=state 常駐 rngInt)にシャッフルしてから提示する
  // （「２枚を裏向きにしてシャッフルし」＝相手の並び順を伏せる）。faceDown と併用で真のブラインド選択。
  const presentCandidates = step.shuffle ? shuffle(candidates) : candidates;
  const selected = await chooseCardEntries(presentCandidates, {
    title: step.title || `${context.card.name}の選択`,
    lead: step.lead || defaultSelectLead(min, max, presentCandidates.length),
    min,
    max,
    forceDialog: step.forceDialog !== false,
    // 権威サーバ: スクリプト選択は既定で能力主体（context.owner）の席へ往復させる。
    // 相手誘発(opponentEnter等)が能動側ターンに選ぶ場合、未指定だと能動側へ誤配送＝手札漏れ。
    // chooser:"opponent" 指定時のみ相手席へ振る。
    promptSeat: chooserSeat,
    // E-XB6: faceDown:true は候補の正体（名前/番号/スタッツ/instanceId/索引）を伏せて提示する
    // （裏向きのブラインド選択・T13＝相手へ余計な公開情報を渡さない）。解決は choiceIndex で実カードへ写像。
    faceDown: Boolean(step.faceDown),
    // CPU対戦(src/22): 用途タグ。DSLの明示指定(purpose/role)が最優先、無ければ消費opから推論。
    purpose:
      step.purpose ||
      step.role ||
      (typeof aiInferScriptSelectPurpose === "function" ? aiInferScriptSelectPurpose(step, context) : undefined),
    // 誤爆防止（ユーザー方針）: 宣言前まで完全に巻き戻せる時（resolutionCancelAllowed）だけキャンセルできる。
    // キャンセルすると script は中断し、解決側(src/07 resolvePendingAbility)が使用回数を消費せず「使用前」に戻す。
    // T2（オーナー裁定 2026-10-14）: コスト支払い後・カード移動後・効果の途中の必須選択は強制（キャンセル不可）。
    // min 0（「〜まで」）は「選ばない」を従来どおり許す。
    allowCancel: min === 0 || resolutionCancelAllowed(context),
  });
  if (selected === null && min === 0) {
    context.vars[step.var] = []; // 任意選択の取り消し＝0枚選択（後続は空の var で続行）
    markScriptSelectionDeclined(context, step.var);
    return true;
  }
  if (!selected || selected.length < min) {
    context.vars[step.var] = [];
    addLog(step.cancelMessage || `${context.card.name}のカードを選んでください。`);
    return step.require === false ? true : { ok: false, reason: "selection_cancelled" };
  }
  context.vars[step.var] = selected;
  if (selected.length === 0) {
    markScriptSelectionDeclined(context, step.var);
  }
  return true;
}

// pt-final(5): 候補はあったが「選ばない」を選んだ var を覚える（後続の moveSelected が「動かすカードがありません」
// と候補なしのような文言を出さないため）。context.vars と同じ寿命（vars の別名キー）。
function markScriptSelectionDeclined(context, varName) {
  if (varName && context?.vars) {
    context.vars[`__declined:${varName}`] = true;
  }
}

function scriptSelectionDeclined(step, context) {
  const name = step?.var || step?.selection;
  return Boolean(name && context?.vars?.[`__declined:${name}`]);
}

function groupScriptCandidates(candidates, step) {
  if (!step.groupBy) {
    return candidates;
  }
  const groups = new Map();
  candidates.forEach((entry) => {
    const key = scriptGroupKey(entry.card, step.groupBy);
    if (!key) {
      return;
    }
    const group = groups.get(key) || [];
    group.push(entry);
    groups.set(key, group);
  });
  const requiredSize = step.groupSizeGte || 1;
  return [...groups.entries()]
    .filter(([, group]) => group.length >= requiredSize)
    .map(([key, group]) => ({
      ...group[0],
      group,
      note: step.note || `${key} ${group.length}枚`,
    }));
}

function scriptGroupKey(card, groupBy) {
  if (groupBy === "name") {
    return card.name;
  }
  if (groupBy === "id") {
    return card.id;
  }
  return card[groupBy];
}

// pt-final(6): 選んだカードの能力をその場で使う（useSelectedCardAbility＝忍び巻物「ソウルの《忍法》を使う」・
// 秘剣 絶命陣 等）選択は、今使える能力を持つカードだけを候補にする。以前は今使えない《忍法》（タイミング外・
// コスト不足・対象なし）も候補に出し、事前充足（canSatisfyScriptSteps）も通ってしまうため、使えないのに
// 「ソウルの《忍法》を使う」が出て、選ぶと「現在のタイミングで使える能力がありません」で終わっていた。
function scriptCardSelectionCandidates(step, context) {
  const entries = scriptCardSelectionCandidatesBase(step, context);
  if (!step?.var || !scriptVarLaterUsedAsAbility(context, step.var)) {
    return entries;
  }
  return entries.filter((entry) => scriptSelectionHasUsableAbility(entry, context));
}

function scriptVarLaterUsedAsAbility(context, varName) {
  const steps = context?.__scriptSteps;
  if (!Array.isArray(steps)) {
    return false;
  }
  const start = Number.isInteger(context.__scriptIndex) ? context.__scriptIndex + 1 : 0;
  for (const later of steps.slice(start)) {
    if (later?.op === "selectCards" && later.var === varName) {
      return false;
    }
    if (later?.op === "useSelectedCardAbility" && (later.var || later.selection) === varName) {
      return true;
    }
  }
  return false;
}

// useSelectedCardAbilityForScript が使う能力の判定（タイミング・使用条件）に、対象の有無とコストの支払い可否を足したもの。
function scriptSelectionHasUsableAbility(entry, context) {
  if (!entry?.card) {
    return false;
  }
  const player = context.player || state.players[context.owner];
  const timing = state.pendingAttack || state.pendingAction ? "counter" : state.phase;
  return (entry.card.abilities || []).some((ability) => {
    try {
      if (!canUseAbilityFromScriptSelection(ability, entry) || !abilityTimingIncludes(ability, timing)) {
        return false;
      }
      if (!checkAbilityConditions(ability, context.owner, { ...context, card: entry.card, hostCard: context.card, ability })) {
        return false;
      }
      if (ability.target && targetCandidatesFromSpec(ability.target, context.owner, { card: entry.card, ability }).length === 0) {
        return false;
      }
      const costSteps = adjustedAbilityCostSteps(player, entry.card, ability);
      return canPayStructuredCost(player, costSteps, { sourceCard: entry.card, selectedCard: entry.card, allowInteractiveSelection: true }).ok;
    } catch (error) {
      return true; // 判定不能は従来どおり候補に残す
    }
  });
}

function scriptCardSelectionCandidatesBase(step, context) {
  const from = step.from || "field";
  if (from === "var") {
    // E-XB6(X-SS03/0012 カリスマジック): 直前の選択(var)のエントリを候補にする（「君が選んだ2枚から
    // 相手が1枚選ぶ」型の2段選択）。sourceVar（単一）か sourceVars（複数=マージ）で参照する。
    // 各エントリは元の source/index/owner を保持したまま渡し、後段の callSelected/moveSelected が
    // 正しい実ゾーンから取り出せるようにする。
    const varNames = Array.isArray(step.sourceVars)
      ? step.sourceVars
      : [step.sourceVar].filter(Boolean);
    const seen = new Set();
    const entries = [];
    for (const name of varNames) {
      for (const entry of scriptSelection({ var: name }, context)) {
        if (!entry?.card || (entry.card.instanceId && seen.has(entry.card.instanceId))) {
          continue;
        }
        if (entry.card.instanceId) {
          seen.add(entry.card.instanceId);
        }
        if (!scriptCardMatches(entry.card, entry.owner ?? context.owner, entry.zone, step, context)) {
          continue;
        }
        entries.push({
          ...entry,
          note: step.note || entry.note || scriptSourceLabel(entry.source || "drop"),
        });
      }
    }
    return entries;
  }
  if (from === "pendingAttackers") {
    return getPendingAttackers()
      .filter((entry) =>
        scriptControllerMatches(step.controller, entry.owner, context.owner) &&
          scriptCardMatches(entry.card, entry.owner, entry.zone, step, context),
      )
      .map((entry) => ({
        ...entry,
        source: "field",
        note: step.note || zoneLabel(entry.zone),
      }));
  }
  if (from === "movedToDrop") {
    const movedEntries = context.movedToDropEntries || (context.movedToDrop || []).map((card) => ({
      owner: context.owner,
      card,
    }));
    return movedEntries
      .filter((entry) => scriptControllerMatches(step.controller, entry.owner, context.owner))
      .map((entry) => {
        const pile = state.players[entry.owner]?.drop || [];
        const index = pile.findIndex((card) => card.instanceId === entry.card?.instanceId);
        return index >= 0 ? { ...entry, index, source: "drop", note: step.note || scriptSourceLabel("drop") } : null;
      })
      .filter((entry) => entry && scriptCardMatches(entry.card, entry.owner, null, step, context));
  }
  if (from === "field") {
    // rule-zones-5: 選んだカードを後続の moveSelected{to:"hand"} で手札に戻す選択なら、「手札に戻せない」カードは選べない。
    const returnsToHand = scriptVarLaterMovedToHand(context, step.var);
    return allFieldTargets((card, owner, zone) =>
      scriptControllerMatches(step.controller, owner, context.owner) &&
        scriptCardMatches(card, owner, zone, step, context) &&
        !(returnsToHand && cannotReturnToHand(card, makeEffectCause(context, owner))),
    ).map((entry) => ({
      ...entry,
      source: "field",
      note: step.note || zoneLabel(entry.zone),
    }));
  }
  const candidates = [];
  const fromPiles = Array.isArray(from) ? from : [from];
  for (const pileKey of fromPiles) {
    for (const owner of scriptOwnersForController(step.controller || "self", context.owner)) {
      const pile = scriptPileForSource(owner, pileKey, context, step);
      if (!pile) {
        continue;
      }
      const hostEntry = pileKey === "soul" && step.hostVar
        ? scriptSelection({ var: step.hostVar }, context)[0]
        : null;
      const soulHost = pileKey === "soul" && step.hostVar
        ? hostEntry?.card || context.card
        : context.card;
      // hostVar で選んだ場カードのソウルは、そのホストの持ち主（ホストを選んだ席）のカードとして扱う
      // （相手の場のカードのソウルは相手のドロップへ・誘発も相手側。X-BT04/0058）。未選択時は従来どおり。
      const soulOwner = hostEntry?.card && Number.isInteger(hostEntry.owner) ? hostEntry.owner : owner;
      if (hostEntry?.card && candidates.some((entry) => entry.source === "soul" && entry.sourceCard === soulHost)) {
        continue; // controller:"any" 等で同じホストのソウルを席ごとに二重列挙しない
      }
      pile.forEach((card, index) => {
        if (!scriptCardMatches(card, soulOwner, null, step, context)) {
          return;
        }
        candidates.push({
          card,
          index,
          owner: soulOwner,
          source: pileKey,
          sourceCard: pileKey === "soul" ? soulHost : null,
          note: step.note || scriptSourceLabel(pileKey),
        });
      });
    }
  }
  return candidates;
}

// rule-zones-5: 実行中の script（context.__scriptSteps / __scriptIndex）で、varName の選択が後続の
// moveSelected{to:"hand"} で無条件に動かされるか（同じ並びか、「選んだら」の ifSelection.then の中のみ。
// ifCondition/chooseBranch 等の条件分岐の先は、手札以外へ動かす分岐もあり得るので数えない）。同名 var の再選択で打ち切る。
function scriptVarLaterMovedToHand(context, varName) {
  const steps = context?.__scriptSteps;
  if (!varName || !Array.isArray(steps)) {
    return false;
  }
  const visit = (list) => {
    for (const step of list || []) {
      if (!step || typeof step !== "object") {
        continue;
      }
      if (step.op === "selectCards" && step.var === varName) {
        return false;
      }
      if (step.op === "moveSelected" && step.to === "hand" && (step.var || step.selection) === varName) {
        return true;
      }
      if (step.op === "ifSelection" && Array.isArray(step.then) && visit(step.then)) {
        return true;
      }
    }
    return false;
  };
  const start = Number.isInteger(context.__scriptIndex) ? context.__scriptIndex + 1 : 0;
  return visit(steps.slice(start));
}

function scriptCardMatches(card, owner, zone, step, context) {
  if (!card) {
    return false;
  }
  if (step.excludeSource === true && card.instanceId === context.card?.instanceId) {
    return false;
  }
  // excludeBattling（S-UB-C03/0074「バトルしていないキャラ1枚を選び」）: 進行中のバトルに
  // 参加している（攻撃側/防御対象の）カードを候補から除外する。
  if (step.excludeBattling === true && card.instanceId && pendingBattleCardIds().has(card.instanceId)) {
    return false;
  }
  // X17(D-BT01/0102): 「バトルしている〜を選び」= 進行中バトルの参加者（攻撃側/防御対象）のみに絞る包含側フィルタ。
  if (step.onlyBattling === true && !(card.instanceId && pendingBattleCardIds().has(card.instanceId))) {
    return false;
  }
  // X20(D-BT01/0028): 場からの選択をゾーンで絞る（「相手のセンターのモンスター」等。filter.zone は
  // matchesCardFilter が解釈しないため、step.zones で明示する）。
  if (Array.isArray(step.zones) && zone && !zoneListIncludes(step.zones, zone)) {
    return false;
  }
  // E-PR3(PR/0175 バディ・リコール / PR/0106 / 出荷済み bf-h-eb01-0013): selectCards の候補判定にも
  // owner を渡し、filter.buddy を「ドロップ/デッキ/手札等の場外」でも検索主の登録バディ名で判定させる
  // （E-XC15 が searchDeckToHand に入れた owner 伝播と同型。場のカードは findFieldCardSlot で所有者を
  //  特定できるため owner は無視される＝場・field 経路の挙動は不変。owner は from 各経路で pile/場の所有者）。
  // 相対フィルタ（発生源カード基準）: matchesCardFilter は sameInstanceAsSource 等を解釈しない
  // （effect 経路は matchesRelativeCardFilter 側・src/15 が担うが、script の selectCards/callSelected/
  //  moveSelected 経路はここを通る）。従来これらのキーは黙殺され「このカード自身１枚」を厳密に絞れず、
  //  手札発動の自己コール（X-SS03/0048）が counter timing の事前ドロップ後にドロップの同名別インスタンスを
  //  誤コールし得た。context.card 基準で instanceId/id/name を評価し、残りの汎用述語のみ matchesCardFilter へ
  //  渡す（未使用なら strip は no-op＝完全後方互換。script 経路での使用は PR/0473・PR/0474・X-SS03/0045・0048
  //  の4枚のみで、いずれも「このカード自身」を意図＝厳密化は狭義の正しさ向上のみ）。
  const rawFilter = step.filter || {};
  if (rawFilter.sameInstanceAsSource && card.instanceId !== context.card?.instanceId) {
    return false;
  }
  if (rawFilter.sameIdAsSource && card.id !== context.card?.id) {
    return false;
  }
  if (rawFilter.sameNameAsSource && card.name !== context.card?.name) {
    return false;
  }
  const { sameInstanceAsSource, sameIdAsSource, sameNameAsSource, ...cardFilter } = rawFilter;
  if (!matchesCardFilter(card, cardFilter, { owner })) {
    return false;
  }
  // filter.sameNameAsVar: 先に選んだ別の選択(var)のカードと同じカード名のみ（爆裂魔神丸の術等）。
  if (step.filter?.sameNameAsVar) {
    const refName = scriptSelection({ var: step.filter.sameNameAsVar }, context)[0]?.card?.name;
    if (!refName || card.name !== refName) {
      return false;
    }
  }
  // E3(D-EB02/0052 ライドチェンジ！): filter.differentNameFromVar — 先に選んだ別の選択(var)の
  // カードと「カード名が違う」もののみ（sameNameAsVar の逆）。var 未選択時は制約なし（候補を残す）。
  if (step.filter?.differentNameFromVar) {
    const refName = scriptSelection({ var: step.filter.differentNameFromVar }, context)[0]?.card?.name;
    if (refName && card.name === refName) {
      return false;
    }
  }
  // filter.sizeNotEqualVar: 先に選んだ別の選択(var)のカードとサイズが異なるもののみ（H-BT04/0039）。
  if (step.filter?.sizeNotEqualVar) {
    const refCard = scriptSelection({ var: step.filter.sizeNotEqualVar }, context)[0]?.card;
    if (!refCard || effectiveSize(card) === effectiveSize(refCard)) {
      return false;
    }
  }
  if (step.callable && !isCallableMonster(card)) {
    return false;
  }
  if (step.callable && !checkCardConditions(card.callConditions, owner)) {
    return false;
  }
  // MR15-1: 「今コールできないカード」は候補に出さない。
  // callable:true は「この選択はコールのため」の宣言で、消費側は必ずコール系op（callSelected/
  // callSelectedToEmptyZones/stackCallSelected と、その後段の modifySelectedStats 等）。ところが
  // 必殺モンスター等の「今は出せない」判定はコール実行時（callSelectedForScript 冒頭）にしか無く、
  // その手前で payCardCostForSelection がコールコストを払ってしまう並びのカードがある
  // （td07-0011 スピードサモン: selectCards → selectZone → payCardCostForSelection → callSelected）。
  // 結果、コストだけ払ってコールは拒否され、払い戻しも無い＝コストで差し出した場のカードが
  // 「手札のカードのソウル」に取り残されてゲーム外へ消えた（D-BT01/0013 アスモダイのコールコストで実証）。
  // 選べなければ払いようが無いので、候補段階で弾くのが筋。
  if (step.callable && !canCallCardNow(owner, card, scriptCallOptionsFor(step, context))) {
    return false;
  }
  if (step.canUseForFlag && !canUseCardForFlag(state.players[owner], card)) {
    return false;
  }
  if (step.canPayCost) {
    const payment = canPayCardCost(state.players[owner], card, step.canPayCost, card, {
      sourceCard: card,
      allowInteractiveSelection: true,
    });
    if (!payment.ok) {
      return false;
    }
  }
  if (step.zone && zone !== step.zone) {
    return false;
  }
  return true;
}

function scriptControllerMatches(controller = "self", owner, contextOwner) {
  if (controller === "any") {
    return true;
  }
  if (controller === "opponent") {
    return owner !== contextOwner;
  }
  return owner === contextOwner;
}

function scriptOwnersForController(controller = "self", contextOwner) {
  if (controller === "any") {
    return [0, 1];
  }
  if (controller === "opponent") {
    return [1 - contextOwner];
  }
  return [contextOwner];
}

function scriptPileForSource(owner, from, context, step = {}) {
  if (from === "soul") {
    // X16(D-BT01/0020): hostVar 指定時は「事前に選択した場カード」のソウルを読む
    //（既定は従来通り発生源カード自身のソウル＝後方互換）。
    if (step.hostVar) {
      const host = scriptSelection({ var: step.hostVar }, context)[0]?.card;
      if (host) {
        return host.soul || [];
      }
      // 事前充足チェック(canSatisfyScriptSteps)では hostVar が未確定のため、
      // その owner の場カード全ソウルの和集合で楽観近似する（実行時は上の host 経路が使われる）。
      return zones.flatMap((zone) => state.players[owner]?.field?.[zone]?.soul || []);
    }
    return context.card?.soul || [];
  }
  return state.players[owner]?.[from] || null;
}

function scriptSourceLabel(from) {
  return {
    hand: "手札",
    drop: "ドロップ",
    deck: "デッキ",
    gauge: "ゲージ",
    soul: "ソウル",
    field: "場",
  }[from] || from;
}

// E-PR9(PR/0311 超勇者 アルスグランデ): revealTopCard で公開した実カード(context.revealedCard)を
// selectCards 互換の var（{card,owner,index,source:"deck"}）へ橋渡しする。以後 callSelectedToEmptyZones
// 等の script call/move op が、デッキ上に残っている当カードを『実カードのまま（識別子・印字コストを保って）』
// 動かせる。callTopDeckAsMonster（裏向きトークン化・コスト無視）や useTopDeckCardIfMatchesElseBottom
// （spell/impact 限定・無償）では表現できなかった「公開したそのカードを【コールコスト】を払ってコール」を実現する。
// takeScriptSelectionCards が source:"deck" を scriptPileForSource(owner,"deck") 経由で findIndex→splice する
// ため index は近似でよいが、現在のデッキ位置を入れておく。既存カードはこの op を持たない＝新規追加のみ。
function revealedCardToVarForScript(step, context) {
  const revealed = context.revealedCard;
  const owner = context.revealedCardOwner ?? context.owner;
  const deck = state.players[owner]?.deck || [];
  const index = revealed ? deck.findIndex((c) => c.instanceId === revealed.instanceId) : -1;
  if (!revealed || index < 0) {
    context.vars[step.var] = [];
    return step.require === false ? true : { ok: false, reason: "no_revealed_card" };
  }
  context.vars[step.var] = [{ card: revealed, owner, index, source: "deck", zone: null }];
  return true;
}

// 発生源カードが、選択カード(var)と同じカード名を『追加のカード名』として得る（そのターン中。RD メタモルエフェクト 0016）。
// card.additionalNames[] に積み、clearTurnModifiers(ターン終了)でクリアされる。matchesCardFilter の name系が参照する。
// このカード以外(excludeSource)の発生源側の場のカードを「全て」ドロップゾーンに置く（強制・非対話）。
// 四角炎王バーンノヴァ 0006「このカード以外の君の場のカード全てをドロップゾーンに置き」用。
function moveAllOwnFieldToDropForScript(step, context) {
  const player = state.players[context.owner];
  const moved = [];
  zones.forEach((zone) => {
    const card = player.field[zone];
    if (!card) {
      return;
    }
    if (step.excludeSource && card.instanceId === context.card?.instanceId) {
      return;
    }
    if (step.filter && !matchesCardFilter(card, step.filter)) {
      return;
    }
    player.field[zone] = null;
    player.drop.push(...(card.soul || []));
    card.soul = [];
    player.drop.push(card);
    // ※「ドロップゾーンに置く」は破壊ではないためライフリンクは発動しない（公式: 破壊≠ドロップ送り）。
    if (zone === "item" && player.arrivalCardId === card.instanceId) {
      player.arrivalCardId = null; // 着任アイテムを流す場合は着任フラグをクリア
    }
    recordLeftFieldEventWindow(card, context.owner, zone); // 離場窓（lastLeftFieldCardMatches）
    moved.push(card);
  });
  if (moved.length > 0) {
    addLog(`${context.card?.name || "効果"}の効果で${moved.map((c) => c.name).join("、")}をドロップゾーンに置きました。`);
  }
  return true;
}

// 選択済みの複数var(フィールドカード)の指定stat(既定critical=打撃力)を合計し、その分を1回のダメージとして与える。
// ギガハウリング・クラッシャー 0026「モンスター1枚＋アイテム1枚の打撃力合計分ダメージ」用。
function dealDamageBySelectedStatSumForScript(step, context) {
  const stat = step.stat || "critical";
  let sum = 0;
  (step.vars || []).forEach((v) => {
    const card = scriptSelection({ var: v }, context)[0]?.card;
    if (card) {
      sum += visibleFieldStat(card, stat);
    }
  });
  const seat = step.player === "opponent" ? 1 - context.owner : context.owner;
  if (sum > 0) {
    const finish = (dealt) => {
      addLog(`${context.card?.name || "効果"}の効果で${state.players[seat].name}に${dealt}ダメージ！`);
      return true;
    };
    const dealt = applyDamageToPlayerAsk(seat, sum, {
      sourceName: context.card?.name,
      sourceCard: context.card,
      sourceOwner: context.owner, // preventOpponentEffectDamage（相手効果ダメ無効）の判定に必要
      ignorePrevention: Boolean(step.ignorePrevention),
      byEffect: true,
    });
    // 任意コストの軽減（メラク等）を本人に問う時だけ非同期（呼び出し元の step 分岐は Promise をそのまま返す）。
    return dealt?.then ? dealt.then(finish) : finish(dealt);
  }
  return true;
}

// そのターン中、指定コントローラ(既定opponent)のカードが攻撃した時、対象を選択済みモンスター(var)へ強制変更する
// ターンスコープの再誘導フラグを張る（0061）。攻撃宣言(src/09)側が生存する限り対象を差し替える。
function setAttackRedirectThisTurnForScript(step, context) {
  const target = scriptSelection(step, context)[0];
  if (!target?.card) {
    return true;
  }
  const seat = step.controller === "self" ? context.owner : 1 - context.owner;
  state.attackRedirectThisTurn ||= [null, null];
  state.attackRedirectThisTurn[seat] = { owner: target.owner, instanceId: target.card.instanceId };
  addLog(`${context.card?.name || "効果"}の効果で、このターン${state.players[seat].name}の攻撃は${target.card.name}へ向かいます。`);
  return true;
}

// 「お互いは〜してよい。したファイターはA、しなかったファイターはB」（H-PP01/0030 ゴッド★フナヤマ等）。
// 各プレイヤーに confirmChoiceAsync で個別に確認し（CPU対戦のseam・権威サーバの往復も通る）、
// 選んだ側の branch をそのプレイヤーを owner とする context で実行する。
async function eachPlayerConfirmBranchForScript(step, context) {
  for (const seat of [context.owner, 1 - context.owner]) {
    const accepted = await confirmChoiceAsync(seat, step.prompt || "使いますか？", {
      yesLabel: step.yesLabel || "はい",
      noLabel: step.noLabel || "いいえ",
      purpose: "use-optional",
    });
    const branch = accepted ? step.then : step.else;
    if (Array.isArray(branch) && branch.length > 0) {
      // 片方の branch が失敗（選択キャンセル等）しても、もう片方のプレイヤーの確認・実行は必ず行う。
      await executeAbilityScript(branch, {
        ...context,
        owner: seat,
        player: state.players[seat],
      });
    }
  }
  return true;
}

// 「選んだカードに書かれている能力全てを、そのターン中得る」（H-SS01 バーンノヴァ等）。
// abilities/continuous はクローンして発生源カードに追加（__turnCopy 印）、keywords は turnKeywords へ。
// 除去は clearTurnModifiers（state.turnAbilityCopyHosts 経由。ホストが場を離れても剥がれる）。
function gainSelectedCardAbilitiesForTurnForScript(step, context) {
  const entries = scriptSelection(step, context);
  const host = context.card;
  if (!host || entries.length === 0) {
    return step.require === false ? true : { ok: false, reason: "no_selected_cards" };
  }
  for (const entry of entries) {
    const source = entry.card;
    if (!source) {
      continue;
    }
    (source.abilities || []).forEach((ability, index) => {
      const cloned = deepClone(ability);
      cloned.id = `${host.instanceId}-turncopy-${source.id}-${index}`;
      cloned.__turnCopy = true;
      host.abilities ||= [];
      host.abilities.push(cloned);
    });
    (source.continuous || []).forEach((effect) => {
      const cloned = deepClone(effect);
      cloned.__turnCopy = true;
      host.continuous ||= [];
      host.continuous.push(cloned);
    });
    (source.keywords || []).forEach((keyword) => {
      host.turnKeywords ||= [];
      host.turnKeywords.push(keyword);
    });
    copyCardLevelAbilityFieldsForTurn(host, source);
    addLog(`${host.name}はそのターン中、${source.name}に書かれている能力全てを得ました。`);
  }
  return true;
}

// 「書かれている能力全てを得る」: カード単位のフィールドで表した能力（効果で破壊されない＝destroyImmunity、
// 「場から離れる場合〜場に残す」＝destroyReplacement/leaveFieldReplacement 等、攻撃耐性、手札に戻せない）も得る。
// 元の値を host.turnCopySavedFields に退避し、clearTurnModifiers（restoreTurnCopiedCardFields）で戻す。
// 配列形は連結、単一オブジェクト形は host が未所持の時だけ得る（同種の置換を2つ持てないエンジン制約）。
const TURN_COPY_ARRAY_FIELDS = ["destroyImmunity", "attackResistances", "allyLeaveFieldReplacement"];
const TURN_COPY_OBJECT_FIELDS = ["destroyReplacement", "leaveFieldReplacement", "allyDestroyReplacement", "lifeZeroReplacement"];
function copyCardLevelAbilityFieldsForTurn(host, source) {
  const save = (field) => {
    host.turnCopySavedFields ||= {};
    if (!Object.prototype.hasOwnProperty.call(host.turnCopySavedFields, field)) {
      host.turnCopySavedFields[field] = host[field] === undefined ? null : deepClone(host[field]);
    }
  };
  TURN_COPY_ARRAY_FIELDS.forEach((field) => {
    if (!source[field]) return;
    const add = (Array.isArray(source[field]) ? source[field] : [source[field]]).map((entry) => deepClone(entry));
    if (!add.length) return;
    save(field);
    const current = host[field] ? (Array.isArray(host[field]) ? host[field] : [host[field]]) : [];
    host[field] = [...current, ...add];
  });
  TURN_COPY_OBJECT_FIELDS.forEach((field) => {
    if (!source[field] || host[field]) return;
    save(field);
    host[field] = deepClone(source[field]);
  });
  if (source.cannotReturnToHand && !host.cannotReturnToHand) {
    save("cannotReturnToHand");
    host.cannotReturnToHand = true;
  }
}

function restoreTurnCopiedCardFields(card) {
  const saved = card?.turnCopySavedFields;
  if (!saved) return;
  Object.keys(saved).forEach((field) => {
    if (saved[field] === null) {
      delete card[field];
    } else {
      card[field] = saved[field];
    }
  });
  card.turnCopySavedFields = null;
}

function gainNameAsSelectedForScript(step, context) {
  const entry = scriptSelection(step, context)[0];
  const name = entry?.card?.name;
  const self = context.card;
  if (name && self) {
    self.additionalNames = [...(self.additionalNames || []), name];
    addLog(`${self.name}はそのターン中「${name}」としても扱われます。`);
  }
  return true;
}

function scriptSelection(step, context) {
  const key = step.var || step.selection || step.cardVar;
  if (key === "$target" && context.target?.card) {
    return [{ ...context.target, source: "field" }];
  }
  const selected = context.vars?.[key];
  if (!selected) {
    return [];
  }
  return Array.isArray(selected) ? selected : [selected];
}

function takeScriptSelectionCards(selection) {
  const movedCards = [];
  for (const entry of [...selection].sort((left, right) => (right.index ?? 0) - (left.index ?? 0))) {
    if (entry.source === "field") {
      const typeAtLeave = entry.card ? effectiveCardType(entry.card) : null; // 離場時点の型（detach で印字の型へ戻る）
      const card = detachFieldCardForMove(entry.owner, entry.zone, entry.card);
      if (card) {
        movedCards.unshift({ ...entry, card, typeAtLeave });
      }
      continue;
    }
    const pile = scriptPileForSource(entry.owner, entry.source, { card: entry.sourceCard });
    if (!pile) {
      continue;
    }
    const currentIndex =
      pile[entry.index]?.instanceId === entry.card.instanceId
        ? entry.index
        : pile.findIndex((card) => card.instanceId === entry.card.instanceId);
    if (currentIndex >= 0) {
      movedCards.unshift({ ...entry, card: pile.splice(currentIndex, 1)[0] });
    }
  }
  return movedCards;
}

function detachFieldCardForMove(owner, zone, expectedCard = null) {
  const player = state.players[owner];
  const card = player?.field?.[zone];
  if (!card || (expectedCard && card.instanceId !== expectedCard.instanceId)) {
    return null;
  }
  const lifeLinkNullifiedAtLeave = isAbilitiesNullified(card); // 離場直前に捕捉（能力無効化中はライフリンク無し）
  const typeAtLeave = effectiveCardType(card); // rule-zones-3: 場離れ誘発はこの時点の型で照合
  player.drop.push(...(card.soul || []));
  card.soul = [];
  // ホストが移動(場外)＝ソウル札がドロップへ落ちる。破壊経路(destroyFieldCard:505)と同様、裏向き奇襲札の公開・
  // selfDroppedFromSoul(ヴィーガー等)・奇襲コール権を発火する（冪等・__soulHost/faceDown 札のみ反応）。
  reconcileFaceDownSoulDrops();
  player.field[zone] = null;
  if (zone === "item" && player.arrivalCardId === card.instanceId) {
    player.arrivalCardId = null;
  }
  applyLifeLink(card, owner, { nullifiedAtLeave: lifeLinkNullifiedAtLeave });
  // 「場から離れた時」誘発(allyLeaveField/opponentLeaveField)は破壊だけでなく非破壊離場(手札戻し/ゲージ/デッキ/
  // ソウル等)でも発火する。ライフリンク(applyLifeLink)と同じ離場サイトで queueLeaveFieldTriggers を鳴らす
  // （destroyFieldCard は 511 で既に鳴らすので、破壊経由と二重にはならない＝各離場は単一経路）。
  queueLeaveFieldTriggers(card, owner, zone, { eventCardTypeAtLeave: typeAtLeave });
  // r3 L4(S-UB-C03/0066): script経由の場外移動(selectCards/moveSelected等)でも印字値を復元する。
  restoreFaceDownMonsterPrint(card);
  // rule-zones-3: ver2.05『変身』『搭乗』『着任』は「装備されている間は」アイテム扱い＝場を離れたら印字の型へ戻す
  // （移動先で装備し直す経路は装備処理側で改めて item にする）。
  card.currentType = card.baseType || card.type;
  return card;
}

// rule-zones-5: 場のカードを（持ち主の）手札へ戻す moveSelected は、効果 returnToHand と同じ正規の単体手札戻し経路
// （手札に戻せない・Z9・X9/E2/E4 離場置換・ソウルガード・状態リセット・ライフリンク・「場から離れた時」・
// 「場のモンスターが手札に戻った時」・自身の「手札に戻った時」）を通す。戻らなかったカードは移動したカードに数えない。
async function returnSelectedFieldEntriesToHandForScript(entries, context) {
  const returned = [];
  for (const entry of entries) {
    const card = state.players[entry.owner]?.field?.[entry.zone];
    if (!card || (entry.card && card.instanceId !== entry.card.instanceId)) {
      continue;
    }
    const leaveCause = makeEffectCause(context, entry.owner);
    if (
      (fieldHasLeaveFieldReplacer(entry.owner) && (await applyAllyLeaveFieldReplacement(card, entry.owner, leaveCause))) ||
      (soulHasLeaveFieldReplacer(card) && (await applySoulLeaveFieldReplacement(card, entry.owner, leaveCause)))
    ) {
      continue;
    }
    const moved = await returnFieldTargetToHandAsync({ owner: entry.owner, zone: entry.zone }, context.card?.name || "効果", {
      returnCause: leaveCause,
    });
    if (moved) {
      returned.push({ ...entry, card: moved });
    }
  }
  return returned;
}

async function moveSelectedForScript(step, context) {
  if (step.to === "deckBottom" && step.order === "choose") {
    return moveSelectedToDeckBottomOrderedForScript(step, context);
  }
  const selection = scriptSelection(step, context);
  const fieldToHand = step.to === "hand"
    ? selection.filter((entry) => entry.source === "field" && scriptMoveDestinationOwner(step, entry, context) === entry.owner)
    : [];
  const returnedEntries = fieldToHand.length > 0 ? await returnSelectedFieldEntriesToHandForScript(fieldToHand, context) : [];
  const movedEntries = takeScriptSelectionCards(selection.filter((entry) => !fieldToHand.includes(entry)));
  if (movedEntries.length === 0 && returnedEntries.length === 0) {
    addLog(
      step.emptyMessage ||
        (scriptSelectionDeclined(step, context)
          ? `${context.card.name}: カードを選ばなかったため、移動はありません。`
          : `${context.card.name}で動かすカードがありません。`),
    );
    return step.require === false ? true : { ok: false, reason: "no_selected_cards" };
  }
  // step.discard: 手札→ドロップを「捨てる」として扱う（公式テキストが「捨て」の札だけデータで指定）。
  // 手札→ドロップの唯一合流点 discardHandCardsToDrop を通し、「手札からドロップに置かれた時」(discardedFromHand)・
  // 場の ally/opponentHandDiscarded・turnHandDiscardedByEffect を発火させる。席ごとに1回のバッチで渡す。
  const discardBySeat = new Map();
  for (const entry of movedEntries) {
    const destinationOwner = scriptMoveDestinationOwner(step, entry, context);
    if (step.discard && entry.source === "hand" && (step.to || "drop") === "drop") {
      const group = discardBySeat.get(destinationOwner) || [];
      group.push(entry.card);
      discardBySeat.set(destinationOwner, group);
      continue;
    }
    moveScriptCardToDestination(entry.card, step.to, destinationOwner, context);
    // 「場かデッキからドロップに置かれた時」誘発（movedToDrop）。宛先がドロップ（未指定既定含む）の時のみ。
    // 移動自体は moveScriptCardToDestination 済みのため alreadyPlaced で誘発の queue のみ行う。
    const destKind = step.to || "drop";
    if (entry.source === "field" && (destKind === "deck" || destKind === "deckBottom")) {
      // rule-zones-7: 場→デッキも「場のモンスターが手札かデッキに戻った時」(returnedToZones に deck を含むリスナー)を発火。
      resetLeftFieldCardState(entry.card);
      queueMonsterReturnedTriggers(entry.card, entry.owner, entry.zone, {
        ...(entry.typeAtLeave ? { eventCardTypeAtLeave: entry.typeAtLeave } : {}),
        returnedTo: "deck",
      });
    }
    if (destKind === "drop") {
      // E5: entry.source==="deck" のときは deckMilled ブロードキャストも飛ぶ（cause=この効果の起因）。
      putCardsToDropWithTrigger(state.players[destinationOwner], destinationOwner, [entry.card], entry.source, { alreadyPlaced: true, cause: makeEffectCause(context, destinationOwner) });
    } else if (destKind === "soul" && context.card) {
      // 「ソウルに入った時」誘発（enteredSoul）。soul 宛先は発生源カード(context.card)のソウルへ入る。
      putCardsToSoulWithTrigger(context.card, destinationOwner, [entry.card], entry.source, { alreadyPlaced: true });
    } else if (destKind === "itemSoul") {
      const itemHost = state.players[destinationOwner]?.field?.item;
      if (itemHost) {
        putCardsToSoulWithTrigger(itemHost, destinationOwner, [entry.card], entry.source, { alreadyPlaced: true });
      }
    }
  }
  discardBySeat.forEach((cards, seat) => {
    discardHandCardsToDrop(state.players[seat], cards, makeEffectCause(context, seat));
  });
  const loggedEntries = [...returnedEntries, ...movedEntries];
  if (step.log === "discard") {
    addLog(`${context.player.name}は${context.card.name}の効果で${loggedEntries.map((entry) => entry.card.name).join("、")}を捨てました。`);
  } else if (step.log) {
    addLog(step.log.replace("{cards}", loggedEntries.map((entry) => entry.card.name).join("、")));
  }
  return true;
}

async function moveSelectedGroupForScript(step, context) {
  const selected = scriptSelection(step, context);
  const movedEntries = [];
  for (const entry of selected) {
    const group = entry.group || [entry];
    const amount = Math.min(step.amount || group.length, group.length);
    let picked = group.slice(0, amount);
    if (step.chooseWithinGroup && group.length > amount) {
      // 同一グループ(同サイズ等)内で「どのカードを最大 amount 枚動かすか」をプレイヤーに選ばせる。
      const chosen = await chooseCardEntries(group, {
        title: step.title || context.card.name,
        lead: step.chooseLead || `動かすカードを${amount}枚まで選んでください。`,
        min: step.require === false ? 0 : Math.min(1, amount),
        allowCancel: step.require === false, // T2: 必須の「どれを動かすか」は強制（キャンセル不可）
        max: amount,
        forceDialog: true,
        promptSeat: context.owner,
      });
      picked = chosen && chosen.length ? chosen : [];
    }
    movedEntries.push(...takeScriptSelectionCards(picked));
  }
  if (movedEntries.length === 0) {
    addLog(step.emptyMessage || `${context.card.name}で動かすカードがありません。`);
    return step.require === false ? true : { ok: false, reason: "no_selected_group_cards" };
  }
  for (const entry of movedEntries) {
    const destinationOwner = scriptMoveDestinationOwner(step, entry, context);
    moveScriptCardToDestination(entry.card, step.to, destinationOwner, context);
    // 「場かデッキからドロップに置かれた時」誘発（movedToDrop）。宛先がドロップ（未指定既定含む）の時のみ。
    // 移動自体は moveScriptCardToDestination 済みのため alreadyPlaced で誘発の queue のみ行う。
    const destKind = step.to || "drop";
    if (entry.source === "field" && (destKind === "deck" || destKind === "deckBottom")) {
      // rule-zones-7: 場→デッキも「場のモンスターが手札かデッキに戻った時」(returnedToZones に deck を含むリスナー)を発火。
      resetLeftFieldCardState(entry.card);
      queueMonsterReturnedTriggers(entry.card, entry.owner, entry.zone, {
        ...(entry.typeAtLeave ? { eventCardTypeAtLeave: entry.typeAtLeave } : {}),
        returnedTo: "deck",
      });
    }
    if (destKind === "drop") {
      // E5: entry.source==="deck" のときは deckMilled ブロードキャストも飛ぶ（cause=この効果の起因）。
      putCardsToDropWithTrigger(state.players[destinationOwner], destinationOwner, [entry.card], entry.source, { alreadyPlaced: true, cause: makeEffectCause(context, destinationOwner) });
    } else if (destKind === "soul" && context.card) {
      // 「ソウルに入った時」誘発（enteredSoul）。soul 宛先は発生源カード(context.card)のソウルへ入る。
      putCardsToSoulWithTrigger(context.card, destinationOwner, [entry.card], entry.source, { alreadyPlaced: true });
    } else if (destKind === "itemSoul") {
      const itemHost = state.players[destinationOwner]?.field?.item;
      if (itemHost) {
        putCardsToSoulWithTrigger(itemHost, destinationOwner, [entry.card], entry.source, { alreadyPlaced: true });
      }
    }
  }
  if (step.log) {
    addLog(step.log.replace("{cards}", movedEntries.map((entry) => entry.card.name).join("、")));
  }
  return true;
}

async function ifSelectionForScript(step, context) {
  const selected = scriptSelection(step, context);
  const branch = selected.length > 0 ? step.then : step.else;
  if (!Array.isArray(branch) || branch.length === 0) {
    return true;
  }
  return executeAbilityScript(branch, context);
}

// repeat{times | timesFrom(amountFrom 仕様), steps:[…], stopWhenNoCandidates}: steps を N 回くり返す汎用 op。
// 「置いた枚数分破壊する（同じカードを選べる）」＝ repeat{timesFrom:selectedCount, steps:[selectCards{1枚・強制}, destroySelected]}
// （毎回選び直すので、ソウルガード等で場に残ったカードを再度選べる）。回数は開始時に1度だけ解決する。
// stopWhenNoCandidates:true は steps 先頭の selectCards の候補が尽きた時点で残りの回を打ち切る（強制選択の空振り中断を防ぐ）。
async function repeatForScript(step, context) {
  const steps = Array.isArray(step.steps) ? step.steps : [];
  const times = step.timesFrom
    ? resolveAmountFrom(step.timesFrom, context)
    : Math.max(0, Math.floor(Number(step.times) || 0));
  const firstSelect = steps.find((inner) => inner?.op === "selectCards");
  for (let index = 0; index < times && steps.length > 0; index += 1) {
    if (step.stopWhenNoCandidates && firstSelect) {
      const remaining = groupScriptCandidates(scriptCardSelectionCandidates(firstSelect, context), firstSelect);
      if (remaining.length === 0) {
        break;
      }
    }
    const result = await executeAbilityScript(steps, context);
    if (result === false || result?.ok === false) {
      return false;
    }
  }
  return true;
}

async function ifTargetControllerForScript(step, context) {
  const targetOwner = context.target?.owner;
  const matches =
    step.controller === "any" ||
    (step.controller === "self" && targetOwner === context.owner) ||
    (step.controller === "opponent" && targetOwner === 1 - context.owner);
  const branch = matches ? step.then : step.else;
  if (!Array.isArray(branch) || branch.length === 0) {
    return true;
  }
  return executeAbilityScript(branch, context);
}

async function ifConditionForScript(step, context) {
  // 統合 follow-up: 権威サーバでも本人へ往復で問う（以前はサーバだけ同期判定＝既定値で確定していた）。
  const matches =
    step.condition?.op === "confirmPrompt"
      ? await confirmPromptForScript(step.condition, context.owner)
      : checkCondition(step.condition || {}, context.owner, context);
  const branch = matches ? step.then : step.else;
  if (!Array.isArray(branch) || branch.length === 0) {
    return true;
  }
  return executeAbilityScript(branch, context);
}

// プレイテスト T8: script の ifCondition{confirmPrompt}（「〜しますか？」「君が小学生なら」等の自己申告）は、
// ローカル対戦では非同期の確認（confirmChoiceAsync＝アプリ内の確認UI・CPU 席は AI・リプレイ記録/順序配信）で問う。
// 同期の checkCondition 経路はネイティブ window.confirm しか出せなかった。権威サーバも confirmChoiceAsync の往復で本人に問う。
async function confirmPromptForScript(condition, owner) {
  return Boolean(
    await confirmChoiceAsync(owner, condition.prompt || "この効果を使いますか？", {
      purpose: "confirmPrompt",
      yesLabel: "はい",
      noLabel: "いいえ",
      defaultAnswer: Boolean(condition.default),
    }),
  );
}

// 宣言可能なカード名の一覧（重複排除）。カード名宣言プロンプト(検索付き)の候補に使う。
function distinctDeclarableCardNames() {
  const names = new Set();
  (cardLibrary || []).forEach((card) => {
    if (card?.name) {
      names.add(card.name);
    }
  });
  return [...names].sort((a, b) => a.localeCompare(b, "ja"));
}

// 汎用プリミティブ: 「カード名１つを宣言し、相手(自分)の手札を見る」。
// 宣言名を context.declaredCardName に記録し、condition declaredNameInZone で参照する。
// 検索付き選択(searchable)で全カード名から1つ宣言。ネット権威版でも宣言者席へ往復する。
async function declareCardNameForScript(step, context) {
  const declarerSeat = context.owner;
  let chosenName = null;
  if (globalThis.__BUDDYFIGHT_TEST__ && typeof globalThis.__forcedDeclaredCardName === "string") {
    chosenName = globalThis.__forcedDeclaredCardName; // テスト専用シーム(検索UIを介さず宣言名を固定)
  } else {
    const candidates = distinctDeclarableCardNames().map((name) => ({
      card: { name, type: "name" },
    }));
    const selected = await chooseCardEntries(candidates, {
      title: `${context.card?.name || ""}のカード名宣言`,
      lead: "カード名を1つ宣言してください（検索で絞り込めます）。",
      min: 1,
      max: 1,
      forceDialog: true,
      allowCancel: false,
      searchable: true,
      promptSeat: declarerSeat,
      purpose: "declare", // CPU対戦(src/22): カード名宣言
    });
    chosenName = selected?.[0]?.card?.name ?? null;
  }
  context.declaredCardName = chosenName;
  if (context.vars) {
    context.vars.declaredCardName = chosenName;
  }
  if (chosenName) {
    addLog(`${state.players[declarerSeat]?.name || ""}は「${chosenName}」を宣言しました。`);
  }
  if (step.reveal) {
    await executeAbilityEffect({ op: "revealHand", player: step.reveal }, context);
  }
  return true;
}

async function chooseBranchForScript(step, context) {
  const options = (Array.isArray(step.options) ? step.options : []).filter(
    (option) =>
      (!option.condition || checkCondition(option.condition, context.owner, context)) &&
      canPayScriptBranchCosts([{ op: "payCost", cost: option.canPayCost || [] }], context) &&
      canPayScriptBranchCosts(option.script || [], context),
  );
  if (options.length === 0) {
    if (step.emptyMessage) {
      addLog(step.emptyMessage);
    }
    return true;
  }
  // 「〜を払ってよい。払わなければ〜」型（支払い条件 canPayCost を持つ選択肢と、持たない＝払わない選択肢がちょうど1つ）
  // は、キャンセル＝「払わない」を選んだのと同じ（急襲のファルゴレム等ゴレム16種・破岩流 豪血壊震撃！）。
  const declineOptions = options.filter((option) => !(Array.isArray(option.canPayCost) && option.canPayCost.length > 0));
  const declineOption =
    declineOptions.length === 1 && declineOptions.length < (Array.isArray(step.options) ? step.options : []).length &&
    (step.options || []).some((option) => Array.isArray(option.canPayCost) && option.canPayCost.length > 0)
      ? declineOptions[0]
      : null;
  // プレイテスト T8: 今選べる分岐が1つだけなら、1択の選択ダイアログは出さずにその分岐を解決する
  // （暗技 鬼哭啾啾を【対抗】で使った時、使える「場のカード全てのソウルを…」だけの1択を毎回確認させていた）。
  // 統合（pt-fix-b T2 と合わせる）: 「払わない」(declineOption) しか残っていない1択はそれを解決する（キャンセルと同じ結果）。
  // 巻き戻し可能（resolutionCancelAllowed）な起動でも分岐の解決自体は盤面を変えないため、後続の最初の選択で引き続き
  // 取りやめられる（ベンジョーはかせ: 1択の分岐を飛ばし、4枚の選択がキャンセル可のまま）。
  if (options.length === 1 && !step.alwaysAsk) {
    const only = options[0].script;
    return Array.isArray(only) && only.length > 0 ? executeAbilityScript(only, context) : true;
  }
  const selected = await chooseCardEntries(
    options.map((option) => ({
      option,
      card: {
        // pt-fix-c T7-8: label の無い分岐（ジャックナイフ・ギフト/斬魔滅葬陣 等）で内部キー(recover/draw)が出ていた
        // ＝効果文(description)を名前に使う。
        name: option.label || option.description || option.key,
        rules: option.description && option.label ? [option.description] : [],
        type: "choice",
      },
      note: option.note || "",
    })),
    {
      title: step.title || `${context.card.name}の効果`,
      lead: step.lead || "解決する効果を選んでください。",
      min: 1,
      max: 1,
      forceDialog: true,
      // 権威サーバ: 分岐選択は能力の主体(context.owner)へ往復させる（未指定だと inferPromptSeat が state.active に誤配送）。
      promptSeat: context.owner,
      purpose: "branch", // CPU対戦(src/22): 効果分岐の選択
      // T2（オーナー裁定 2026-10-14）: 分岐の選択は必須。宣言前まで巻き戻せる時だけキャンセル（＝使用の取りやめ）、
      // それ以外は強制（以前はキャンセルで何も選ばず成功扱い＝コストを払って効果なし／急襲のファルゴレムは払わず破壊もされない）。
      allowCancel: Boolean(declineOption) || resolutionCancelAllowed(context),
    },
  );
  const chosenOption = selected?.[0]?.option || (selected === null ? declineOption : null);
  if (!chosenOption) {
    addLog(`${context.card?.name || "効果"}の効果を選んでください。`);
    return { ok: false, reason: "branch_cancelled" };
  }
  const branch = chosenOption.script;
  if (!Array.isArray(branch) || branch.length === 0) {
    return true; // 何もしない選択肢（script 無し）は正規の選択
  }
  return executeAbilityScript(branch, context);
}

function canPayScriptBranchCosts(script, context) {
  return (script || []).every((step) => {
    if (step.op === "payCost") {
      const costSteps = adjustedCostSteps(
        context.player,
        context.card,
        step.purpose || "activated",
        step.cost || [],
      );
      return canPayStructuredCost(context.player, costSteps, {
        sourceCard: context.card,
        selectedCard: context.card,
        allowInteractiveSelection: true,
      }).ok;
    }
    if (Array.isArray(step.then) && !canPayScriptBranchCosts(step.then, context)) {
      return false;
    }
    if (Array.isArray(step.else) && !canPayScriptBranchCosts(step.else, context)) {
      return false;
    }
    return true;
  });
}

async function payCostForScript(step, context) {
  const costSteps = adjustedCostSteps(
    context.player,
    context.card,
    step.purpose || "activated",
    step.cost || [],
  );
  const payment = await payStructuredCostWithSelection(context.player, costSteps, {
    sourceCard: context.card,
    selectedCard: context.card,
    // T2: 効果の途中で払うコストの選択は、宣言前まで巻き戻せる時以外はキャンセル不可（強制）。
    forceSelection: !resolutionCancelAllowed(context),
  });
  if (!payment.ok) {
    addLog(payment.reason);
    return { ok: false, reason: payment.reason || "script_cost_unpaid" };
  }
  context.costPayment = payment;
  return true;
}

// E2(D-BT03/0063 闘気暴走・0030 牙槍斧 オウガ斬魔): 「ライフを好きなだけ／N まで払う」→
// 払った数値を後続効果（putTopDeckToGauge / modifyStats 等）が amountFrom:{source:"scriptVar", var}
// で参照する汎用op。max: 数値（例 5）or "life"（現ライフ＝「好きなだけ」）。実効上限は「ライフを0以下には
// できない」規則で life-1 に丸める（既存 payLife コストの canPay 判定 src/04「life>amount」＝0063 の
// 「君のライフ以上は払えないぞ！」と同義）。0 払い可（「好きなだけ」「払ってよい」は0を含む・両カードとも任意）。
// 支払額を context.vars[step.var] にスカラーで格納。選択は既存コスト選択と同じ chooseCardEntries 往復
// （promptSeat＝能力主体席・リプレイ決定的）。
async function payLifeChooseForScript(step, context) {
  const owner = context.owner;
  const player = state.players[owner];
  const varName = step.var || "paidLife";
  context.vars = context.vars || {};
  const rawMax = step.max === "life" ? player.life : Math.max(0, Math.floor(Number(step.max) || 0));
  const cap = Math.max(0, Math.min(rawMax, player.life - 1)); // ライフ0にはできない（払える上限＝life-1）
  if (cap <= 0) {
    context.vars[varName] = 0; // 払える額が無い＝0払い（後続の amountFrom は0＝no-op）
    return true;
  }
  const options = [];
  for (let n = 0; n <= cap; n += 1) {
    options.push({ amount: n, card: { name: `${n}`, rules: [], type: "choice" }, note: "" });
  }
  const selected = await chooseCardEntries(options, {
    title: step.title || `${context.card?.name || "効果"}：支払うライフ`,
    lead: step.lead || `払うライフの数値を選んでください（0〜${cap}）。`,
    min: 1,
    allowCancel: false, // T2: 解決途中の必須選択は強制（キャンセル不可）
    max: 1,
    forceDialog: true,
    promptSeat: owner, // 能力主体の席へ（権威サーバ/CPU の誤配送防止）
    purpose: "cost", // CPU対戦(src/22): コスト選択（最小価値方針）
  });
  const paid = Math.max(0, Math.min(cap, selected?.[0]?.amount ?? 0));
  player.life -= paid;
  context.vars[varName] = paid;
  if (paid > 0) {
    addLog(`${player.name}は${context.card?.name || "効果"}でライフを${paid}払いました。`);
  }
  return true;
}

// 順序付きでデッキへ置いた選択のうち、場から来たカードについて「場のモンスターが手札かデッキに戻った時」
// (returnedTo:"deck"＝returnedToZones に "deck" を持つリスナーのみ)を発火する（moveSelected to:deck と同じ規約）。
function queueFieldEntriesReturnedToDeck(entries) {
  entries
    .filter((entry) => entry.source === "field")
    .forEach((entry) => {
      resetLeftFieldCardState(entry.card);
      queueMonsterReturnedTriggers(entry.card, entry.owner, entry.zone, {
        ...(entry.typeAtLeave ? { eventCardTypeAtLeave: entry.typeAtLeave } : {}),
        returnedTo: "deck",
      });
    });
}

async function moveSelectedToDeckBottomOrderedForScript(step, context) {
  const selected = Array.isArray(step.vars)
    ? step.vars.flatMap((varName) => scriptSelection({ var: varName }, context))
    : scriptSelection(step, context);
  const movedEntries = takeScriptSelectionCards(selected);
  if (movedEntries.length === 0) {
    return step.require === false ? true : { ok: false, reason: "no_selected_cards" };
  }
  const owner =
    step.toOwner === "opponent" ? 1 - context.owner :
    step.toOwner === "self" ? context.owner :
    movedEntries[0]?.owner ?? context.owner;
  const player = state.players[owner];
  let remaining = [...movedEntries];
  const ordered = [];
  while (remaining.length > 0) {
    const picked = await chooseCardEntries(remaining, {
      title: step.title || `${context.card.name}のデッキ下順序`,
      lead: `デッキの下から${ordered.length + 1}番目に置くカードを選んでください。`,
      min: 1,
      allowCancel: false, // T2: 解決途中の必須選択は強制（キャンセル不可）
      max: 1,
      forceDialog: true,
      promptSeat: context.owner, // 能力主体の席へ（CPU対戦/権威サーバの誤配送防止）
    });
    const entry = picked?.[0];
    if (!entry) {
      // 保存則: 既に順序確定済み(ordered)のカードも退避する。以前は remaining しか戻さず、確定済みカードが
      // 取り出したまま（どのゾーンにも属さない状態で）ゲームから消滅していた（第13回メカレビュー）。
      player.drop.push(...ordered, ...remaining.map((candidate) => candidate.card));
      return { ok: false, reason: "ordered_selection_cancelled" };
    }
    ordered.push(entry.card);
    remaining = remaining.filter((candidate) => candidate.card.instanceId !== entry.card.instanceId);
  }
  player.deck.unshift(...ordered);
  queueDeckBottomPlacedTriggers(owner, ordered); // E-XB18: 選択カードをデッキ下（順序付き）
  queueFieldEntriesReturnedToDeck(movedEntries); // 場→デッキも「場のモンスターが手札かデッキに戻った時」
  if (step.log) {
    addLog(step.log.replace("{cards}", ordered.map((card) => card.name).join("、")));
  }
  return true;
}

// E-XV3(X-UB02/0052 メガドロイド ラージャー): 選択した（ドロップ等の）カードを「デッキの上に好きな順番で置く」。
// moveSelectedToDeckBottomOrdered の鏡（あちらは「下」＝unshift、こちらは「上」＝push）。デッキ向き規約は
// reorderTopOrdered と同じ「top=末尾」＝ordered[0]（＝1番目に置くカード）を最上段にするため逆順で push する。
// 選択の取り出しは moveSelectedToDeckBottomOrdered と共通の takeScriptSelectionCards（場/ドロップ/手札いずれからも可）。
async function moveSelectedToDeckTopOrderedForScript(step, context) {
  const selected = Array.isArray(step.vars)
    ? step.vars.flatMap((varName) => scriptSelection({ var: varName }, context))
    : scriptSelection(step, context);
  const movedEntries = takeScriptSelectionCards(selected);
  if (movedEntries.length === 0) {
    return step.require === false ? true : { ok: false, reason: "no_selected_cards" };
  }
  const owner =
    step.toOwner === "opponent" ? 1 - context.owner :
    step.toOwner === "self" ? context.owner :
    movedEntries[0]?.owner ?? context.owner;
  const player = state.players[owner];
  let remaining = [...movedEntries];
  const ordered = [];
  while (remaining.length > 0) {
    const picked = await chooseCardEntries(remaining, {
      title: step.title || `${context.card.name}のデッキ上順序`,
      lead: `デッキの上から${ordered.length + 1}番目に置くカードを選んでください。`,
      min: 1,
      allowCancel: false, // T2: 解決途中の必須選択は強制（キャンセル不可）
      max: 1,
      forceDialog: true,
      promptSeat: context.owner, // 能力主体の席へ（CPU対戦/権威サーバの誤配送防止）
      purpose: "scry",
    });
    const entry = picked?.[0];
    if (!entry) {
      // キャンセル時は取り出し済みカードを消失させない（元ゾーンには戻せないためデッキ上へ既定順で退避）。
      // 第13回メカレビュー: 以前は remaining だけを戻し、既に順序確定済み(ordered)のカードが消滅していた。
      // ordered[0] を最上段にする通常時の規約に合わせ、ordered を後（＝より上）に積む。
      for (let i = remaining.length - 1; i >= 0; i -= 1) {
        player.deck.push(remaining[i].card);
      }
      for (let i = ordered.length - 1; i >= 0; i -= 1) {
        player.deck.push(ordered[i]);
      }
      return { ok: false, reason: "ordered_selection_cancelled" };
    }
    ordered.push(entry.card);
    remaining = remaining.filter((candidate) => candidate.card.instanceId !== entry.card.instanceId);
  }
  // ordered[0] を最上段(末尾)にするため逆順 push（reorderTopOrdered と同規約）。
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    player.deck.push(ordered[i]);
  }
  queueFieldEntriesReturnedToDeck(movedEntries); // 場→デッキも「場のモンスターが手札かデッキに戻った時」
  if (step.log) {
    addLog(step.log.replace("{cards}", ordered.map((card) => card.name).join("、")));
  } else {
    addLog(`${context.card?.name || "効果"}で${ordered.length}枚を${player.name}のデッキの上に置きました。`);
  }
  return true;
}

// G4(D-EB01/0025 スクルド): 「君か相手のデッキの上からN枚を見て、好きな順番で元のデッキの上に置く」。
// moveSelectedToDeckBottomOrdered が「下」方向なのに対し、これは「上」方向（並べ替え）。デッキ上=末尾。
// target: "self" | "opponent" | "choose"（既定 self。"choose" は能力主体がどちらのデッキか確認ダイアログで選ぶ）。
async function reorderTopOrderedForScript(step, context) {
  let deckOwner;
  if (step.target === "opponent") {
    deckOwner = 1 - context.owner;
  } else if (step.target === "choose") {
    const chooseOpponent = await confirmChoiceAsync(
      context.owner,
      `${context.card?.name || "効果"}: どちらのデッキの上を見ますか？`,
      { yesLabel: "相手のデッキ", noLabel: "自分のデッキ", purpose: "scry" },
    );
    deckOwner = chooseOpponent ? 1 - context.owner : context.owner;
  } else {
    deckOwner = context.owner;
  }
  const player = state.players[deckOwner];
  let count = step.count || 3;
  if (step.upTo) {
    // R1(2026-10-09): 「デッキの上からN枚までを見て」＝見る枚数 0〜N（デッキ枚数が上限）を能力の主体が選ぶ（CPU 既定=N）。
    count = await chooseUpToAmount(Math.min(count, player.deck.length), {
      title: step.title || `${context.card?.name || "効果"}：見る枚数`,
      lead: `${player.name}のデッキの上から見る枚数を選んでください（0〜${Math.min(count, player.deck.length)}）。`,
      promptSeat: context.owner,
    });
  }
  const revealed = [];
  for (let i = 0; i < count && player.deck.length > 0; i += 1) {
    revealed.push(player.deck.pop()); // top = 末尾（drawCards/moveTopDeckToDrop と同規約）
  }
  if (revealed.length === 0) {
    addLog(`${context.card?.name || "効果"}で見るカードがありません。`);
    return true;
  }
  // 上から1番目..N番目に置くカードを順に選ばせる（1番目=最上段）。
  let remaining = revealed.map((card) => ({ card, owner: deckOwner, zone: "deck", source: "deck" }));
  const ordered = [];
  while (remaining.length > 0) {
    const picked = await chooseCardEntries(remaining, {
      title: step.title || `${context.card?.name || "効果"}のデッキ上順序`,
      lead: `デッキの上から${ordered.length + 1}番目に置くカードを選んでください。`,
      min: 1,
      allowCancel: false, // T2: 解決途中の必須選択は強制（キャンセル不可）
      max: 1,
      forceDialog: true,
      promptSeat: context.owner, // 能力主体の席へ（CPU対戦/権威サーバの誤配送防止）
      purpose: "scry",
    });
    const entry = picked?.[0];
    if (!entry) {
      // キャンセル時は全カードを元の順序(revealed[0]=最上段)で戻し、カード消失を防ぐ。
      for (let i = revealed.length - 1; i >= 0; i -= 1) {
        player.deck.push(revealed[i]);
      }
      return true;
    }
    ordered.push(entry.card);
    remaining = remaining.filter((candidate) => candidate.card.instanceId !== entry.card.instanceId);
  }
  // ordered[0] を最上段に置く。デッキ上=末尾のため、末尾が ordered[0] になるよう逆順で push。
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    player.deck.push(ordered[i]);
  }
  addLog(`${context.card?.name || "効果"}で${player.name}のデッキの上${ordered.length}枚を並べ替えました。`);
  return true;
}

function scriptMoveDestinationOwner(step, entry, context) {
  if (step.toOwner === "self") {
    return context.owner;
  }
  if (step.toOwner === "opponent") {
    return 1 - context.owner;
  }
  return entry.owner ?? context.owner;
}

function moveScriptCardToDestination(card, destination, owner, context) {
  const player = state.players[owner];
  if (destination === "hand") {
    player.hand.push(card);
  } else if (destination === "gauge") {
    player.gauge.push(card);
    queueGaugePlacedTriggers(owner, [card]); // 相手のゲージにカードが置かれた時（0020）
  } else if (destination === "deck") {
    player.deck.push(card);
  } else if (destination === "deckBottom") {
    player.deck.unshift(card);
    queueDeckBottomPlacedTriggers(owner, [card]); // E-XB18: script move の deckBottom 宛先
  } else if (destination === "soul") {
    context.card.soul ||= [];
    context.card.soul.push(card);
    queueSoulCardAddedTriggers(context.card, owner, 1, card); // E-XB24
  } else if (destination === "itemSoul") {
    // 君のアイテムのソウルに入れる（アーマナイト・カーリーの“修羅降臨の儀”）
    const item = player.field.item;
    if (item) {
      item.soul ||= [];
      item.soul.push(card);
      queueSoulCardAddedTriggers(item, owner, 1, card); // E-XB24
    } else {
      player.hand.push(card);
    }
  } else {
    player.drop.push(card);
  }
}

async function destroySelectedForScript(step, context) {
  const selected = scriptSelection(step, context);
  let destroyedCount = 0;
  for (const entry of selected) {
    if (entry.source !== "field") {
      continue;
    }
    const targetCard = state.players[entry.owner]?.field?.[entry.zone];
    if (!targetCard || targetCard.instanceId !== entry.card.instanceId) {
      continue;
    }
    const destroyedName = targetCard.name;
    // 効果破壊として発生源(sourceOwner)を伝播（「君のカードで破壊された時」0030・破壊耐性判定と整合）。
    // asCost:true＝印字の【使用コスト】の破壊を script で書いたもの（百鬼魔導 デスサクリファイス）。コストは効果ではない
    // （公式Q&A No.850/1007/1000/1933）＝byCost の原因で破壊し、「カードの効果で破壊された時」を誘発させない。
    const cause = step.asCost
      ? makeCostDestroyCause(context.owner, context.card || null, entry.owner)
      : makeEffectCause(context, entry.owner);
    const destroyed = await destroyFieldCard(entry.owner, entry.zone, { cause });
    if (destroyed) {
      destroyedCount += 1;
      addDestroyLog(
        step.asCost ? `${context.card.name}のコストで${destroyedName}を破壊しました。` : `${context.card.name}の効果で${destroyedName}を破壊しました。`,
        destroyedName,
      );
    }
  }
  // 実際に破壊した枚数を context へ露出（dealDamage の amountFrom:destroyedCount が参照。破壊耐性で免れた分は除外）。
  context.destroyedCounts = context.destroyedCounts || {};
  context.destroyedCounts[step.var] = destroyedCount;
  // 後続 ifCondition(lastDestroySucceeded) の「破壊したら〜」報酬ゲート用に破壊成立フラグを立てる
  // （effect版 destroy の src/15:1089/1097 と同じ定義＝destroyFieldCard が実カードを返した＝破壊成立。
  //  破壊耐性で場に残った分は destroyedCount に数えない＝false のまま。2026-10-09 オーナー裁定: ソウルガード等で
  //  場に残った分は破壊成功として数える＝src/11 destroyedInPlace がカードを返す）。
  // これが無いと lastDestroySucceeded が常に false になり「破壊したら」報酬が不発だった（F1 恒久FIX）。
  context.lastDestroyed = destroyedCount > 0;
  if (destroyedCount === 0 && step.require !== false) {
    return { ok: false, reason: "no_destroyed_cards" };
  }
  return true;
}

function grantKeywordSelectedForScript(step, context) {
  const selected = scriptSelection(step, context);
  selected.forEach((entry) => {
    const card = entry.card;
    if (!card) {
      return;
    }
    // duration を counterattack 特別扱いより先に判定（effects版 grantKeyword と挙動一致）。
    if (step.duration === "permanent") {
      card.keywords ||= [];
      if (!card.keywords.includes(step.keyword)) {
        card.keywords.push(step.keyword);
      }
    } else if (step.duration === "turn") {
      card.turnKeywords ||= [];
      card.turnKeywords.push(step.keyword);
    } else if (step.keyword === "counterattack") {
      card.counterattack = true;
    } else {
      card.temporaryKeywords ||= [];
      card.temporaryKeywords.push(step.keyword);
    }
  });
  return true;
}

// E-PR11(PR/0389 「Brave Soul Fight！」): selectCards で選んだ場のカードへ、そのターン中のみ有効な
// triggered 能力を付与する。付与情報は素の DSL オブジェクトとしてカードインスタンス(state 内)に持たせる
// (card.grantedTempAbilities)。クロージャは持たない＝room-store 復元・リプレイ・engine-host の state 直列化
// だけで往復する。走査は runTriggeredAbilities(src/14)が card.abilities と一緒に行い、掃除は
// clearTurnModifiers(src/11・ターン終了/場外)と resetLeftFieldCardState(src/08・離場)が turnKeywords と
// 同じ寿命で行う。effects 側は既存 op(destroy / putTopDeckToGauge 等)をそのまま流用する。
function grantTemporaryTriggeredAbilitySelectedForScript(step, context) {
  const template = step.ability;
  if (!template || !template.event) {
    return true; // 付与内容が無ければ何もしない(後方互換の安全弁)
  }
  scriptSelection(step, context).forEach((entry) => {
    const card = entry.card;
    if (!card) {
      return;
    }
    // 素の DSL を deep clone(発生源との参照共有を切る)し、kind:"triggered" を正規化して常駐させる。
    const granted = JSON.parse(JSON.stringify(template));
    granted.kind = "triggered";
    card.grantedTempAbilities ||= [];
    card.grantedTempAbilities.push(granted);
  });
  return true;
}

// E-PR12(PR/0381): selectCards で選んだカードへ、そのターン中のみ有効な攻撃防御耐性
// (attackResistances 相当エントリ)を付与する。E-PR11 と対の一時付与ストレージ card.grantedTempAttackResistances
// に素の DSL で常駐(クロージャ無し・state 直列化往復可)。applicableAttackResistances(src/09)が印字 attackResistances
// と一緒に走査する。掃除は E-PR11 と共通(clearTurnModifiers / resetLeftFieldCardState)。
// 発動側の「ライフ4以下なら」等のゲートは effect.conditions(lifeLte)で op の外に置く(汎用ゲート)。
function grantTemporaryAttackResistanceSelectedForScript(step, context) {
  const entries = Array.isArray(step.resistances)
    ? step.resistances
    : step.resistance
      ? [step.resistance]
      : [];
  if (entries.length === 0) {
    return true; // 付与内容が無ければ何もしない(後方互換の安全弁)
  }
  scriptSelection(step, context).forEach((entry) => {
    const card = entry.card;
    if (!card) {
      return;
    }
    card.grantedTempAttackResistances ||= [];
    entries.forEach((resistance) => {
      card.grantedTempAttackResistances.push(JSON.parse(JSON.stringify(resistance)));
    });
  });
  return true;
}

// E-PR15(PR/0461 「変幻自在のウェイビー」): 直前に選択/移動したカード群($var・selectCards→moveSelected 等で
// context.vars に残る選択結果）の全ワールド名を集め、発生源カード(context.card)へ「そのターン中のみ」の追加ワールド
// として付与する（card.turnWorlds）。多ワールド持ちの選択カードは cardWorlds() 解決で全ワールドを算入。付与は素の
// 文字列配列で state 常駐（クロージャ無し＝room-store 復元・リプレイ・engine-host の state 直列化だけで往復可）。
// cardWorlds()(src/03) が静的 world/worlds と合流して読むので filter.world / worldNotIn / distinctByWorld 等の
// 全読者が新ワールドを自動で拾う。掃除は clearTurnModifiers(src/11・ターン終了/場外)と resetLeftFieldCardState
// (src/08・離場)が turnKeywords と同寿命で行う。選択が空/ワールド不明なら no-op（後方互換の安全弁）。
// カード名ハードコードは無い汎用op（選択されたカードのワールドを見るだけ）。
function gainTemporaryWorldFromVarForScript(step, context) {
  const source = context.card;
  if (!source) {
    return true;
  }
  const worlds = [];
  scriptSelection(step, context).forEach((entry) => {
    const card = entry.card;
    if (!card) {
      return;
    }
    cardWorlds(card).forEach((world) => {
      if (world && !worlds.includes(world)) {
        worlds.push(world);
      }
    });
  });
  if (worlds.length === 0) {
    return true; // 選択が空 or ワールド不明 → 何もしない
  }
  source.turnWorlds ||= [];
  worlds.forEach((world) => {
    // 静的ワールド／既に付与済みと重複するものは積まない（cardWorlds() 側も合流時に重複除去する）。
    if (!cardWorlds(source).includes(world)) {
      source.turnWorlds.push(world);
    }
  });
  return true;
}

// E-PR17(PR/0478 「振り撒く者」): selectCards で選んだ場のカードへ、そのターン中のみ有効な破壊耐性
// (destroyImmunity 相当エントリ)を付与する。E-PR11/E-PR12 と対の一時付与ストレージ card.grantedTempDestroyImmunities
// に素の DSL で常駐(クロージャ無し・state 直列化往復可)。destroyImmunityBlocks(src/11)が印字 destroyImmunity の
// 新 form と同じ判定で走査する。掃除は E-PR11/12/15 と共通(clearTurnModifiers / resetLeftFieldCardState)。
// immunities 例: [{from:{byEffect:true, byOpponent:true}}]（相手のカードの効果で破壊されない）。空なら no-op。
function grantTemporaryDestroyImmunitySelectedForScript(step, context) {
  const entries = Array.isArray(step.immunities)
    ? step.immunities
    : step.immunity
      ? [step.immunity]
      : [];
  if (entries.length === 0) {
    return true; // 付与内容が無ければ何もしない(後方互換の安全弁)
  }
  scriptSelection(step, context).forEach((entry) => {
    const card = entry.card;
    if (!card) {
      return;
    }
    card.grantedTempDestroyImmunities ||= [];
    entries.forEach((immunity) => {
      card.grantedTempDestroyImmunities.push(JSON.parse(JSON.stringify(immunity)));
    });
  });
  return true;
}

function modifySelectedStatsForScript(step, context) {
  const selected = scriptSelection(step, context);
  const duration = step.duration || "battle";
  selected.forEach((entry) => {
    const card = entry.card;
    if (!card) {
      return;
    }
    if (duration === "nextOwnTurnEnd") {
      // 「次の君のターン終了時まで」（アーマナイト・ナーガ 0035）。expireOwner の「次の」ターン終了で失効。
      // 相手ターン中にセット(0035は【対抗】)なら、直後の自分ターン終了で失効(armed=true)。
      // 自分ターン中にセットなら、そのターン終了はスキップし次の自分ターン終了で失効(armed=false)。
      card.scheduledStatBonus ||= [];
      card.scheduledStatBonus.push({
        power: step.power || 0,
        defense: step.defense || 0,
        critical: step.critical || 0,
        expireOwner: context.owner,
        armed: context.owner !== state.active,
      });
      return;
    }
    const prefix = duration === "turn" ? "turn" : "battle";
    applyStatBonus(card, prefix, "power", step.power || 0);
    applyStatBonus(card, prefix, "defense", step.defense || 0);
    applyStatBonus(card, prefix, "critical", step.critical || 0);
  });
  return true;
}

async function restSelectedForScript(step, context) {
  for (const entry of scriptSelection(step, context)) {
    if (entry.card) {
      // Z4(a)(S-UB-C03/0021,0077): grantRestImmunity/ターン限定保護で保護されたカードは
      // 相手の効果でレストされない（cardProtectedFrom、05-stats.js）。
      const restCause = makeEffectCause(context, entry.owner ?? context.owner);
      if (restCause.byOpponent && cardProtectedFrom(entry.card, "rest", restCause)) {
        addLog(`${entry.card.name}は相手のカードの効果でレストされません。`);
        continue;
      }
      // レビュー修正(D-BT01/0082): 効果によるレストは reason:"effect" を明示（eventReasonIs 条件が拾えるように）。
      await restFieldCard(entry.owner ?? context.owner, entry.zone, entry.card, { source: context.card, restCause, reason: "effect" });
    }
  }
  return true;
}

function putSelectedToGaugeForScript(step, context) {
  const selected = scriptSelection(step, context);
  selected.forEach((entry) => {
    if (entry.source !== "field") {
      return;
    }
    const ownerPlayer = state.players[entry.owner];
    if (ownerPlayer?.field?.[entry.zone]?.instanceId === entry.card?.instanceId) {
      putFieldCardToGauge(ownerPlayer, entry.zone);
    }
  });
  return true;
}

function dropSelectedSoulForScript(step, context) {
  if (step.upTo) {
    return dropSelectedSoulUpToForScript(step, context);
  }
  const selected = scriptSelection(step, context);
  selected.forEach((entry) => {
    const owner = entry.owner ?? context.owner;
    const soul = entry.card?.soul || [];
    // E-XB59②(X-UB03/0031 エニグマ・ウィルス②): ソウル内カード自身の自己保護（相手効果のソウルドロップから自身を守る
    //   selfInSoulProtection）を候補から除外する。cause.byOpponent＝このドロップが相手発か（ソウル持ちカードの持ち主 owner と
    //   効果主体 context.owner が別席なら相手発）。自発（自分のコスト等）は byOpponent:false で from:{byOpponent:true} を通さない。
    const cause = { byEffect: true, byOpponent: owner !== context.owner };
    let eligible = soul.filter((soulCard) => !soulCardSelfProtectedFrom(soulCard, "soulDrop", cause));
    // E-XB58(X-UB03/0016 起爆畳): faceDown:true は裏向きソウルのみを候補にする（原文「裏向きのソウル1枚」）。
    if (step.faceDown) {
      eligible = eligible.filter((soulCard) => soulCard?.faceDown);
    }
    const amount = Math.min(step.amount ?? eligible.length, eligible.length);
    const movedCards = [];
    for (let i = 0; i < amount; i += 1) {
      const idx = soul.indexOf(eligible[i]);
      if (idx >= 0) {
        movedCards.push(soul.splice(idx, 1)[0]);
      }
    }
    state.players[owner].drop.push(...movedCards);
    if (movedCards.length > 0 && step.log !== false) {
      addLog(`${entry.card.name}のソウルから${movedCards.map((card) => card.name).join("、")}をドロップゾーンに置きました。`);
    }
    // E1/F2(D-BT02/0097等): ホスト存命のままソウルがドロップへ → soulCardDropped。
    queueSoulCardDroppedTriggers(entry.card, owner, movedCards.length);
  });
  return true;
}

// R1(2026-10-09 オーナー裁定): dropSelectedSoul{upTo:true}＝「選んだカードのソウルN枚までを捨てる／置く」。
// 0〜N（対象ソウル枚数が上限）のどれを置くかを能力の主体が選ぶ（CPU: 相手のカードのソウルは hostile＝最大枚数、自分の
// カードのソウルは cost＝0枚）。upTo 無しは上の同期版（先頭から amount 枚・従来挙動＝既存記録の再生互換）。
async function dropSelectedSoulUpToForScript(step, context) {
  for (const entry of scriptSelection(step, context)) {
    const owner = entry.owner ?? context.owner;
    const soul = entry.card?.soul || [];
    const cause = { byEffect: true, byOpponent: owner !== context.owner };
    let eligible = soul.filter((soulCard) => !soulCardSelfProtectedFrom(soulCard, "soulDrop", cause));
    if (step.faceDown) {
      eligible = eligible.filter((soulCard) => soulCard?.faceDown);
    }
    const amount = Math.min(step.amount ?? eligible.length, eligible.length);
    let picks = [];
    if (amount > 0) {
      const chosen = await chooseCardEntries(
        eligible.map((soulCard) => ({ card: soulCard, owner, source: "soul", note: `${entry.card.name}のソウル` })),
        {
          title: step.title || `${context.card?.name || "効果"}のソウル選択`,
          lead: step.lead || `${entry.card.name}のソウルからドロップゾーンに置くカードを${amount}枚まで選んでください。`,
          min: 0,
          max: amount,
          forceDialog: true,
          promptSeat: context.owner,
          purpose: owner === context.owner ? "cost" : "hostile",
        },
      );
      picks = (chosen || []).map((choice) => choice.card);
    }
    const movedCards = [];
    for (const pick of picks) {
      const idx = soul.indexOf(pick);
      if (idx >= 0) {
        movedCards.push(soul.splice(idx, 1)[0]);
      }
    }
    state.players[owner].drop.push(...movedCards);
    if (movedCards.length > 0 && step.log !== false) {
      addLog(`${entry.card.name}のソウルから${movedCards.map((card) => card.name).join("、")}をドロップゾーンに置きました。`);
    }
    queueSoulCardDroppedTriggers(entry.card, owner, movedCards.length);
  }
  return true;
}

async function discardSelfSoulForScript(step, context) {
  const amount = Math.min(step.amount || 1, context.card?.soul?.length || 0);
  if (amount <= 0) {
    addLog(step.emptyMessage || `${context.card.name}のソウルがありません。`);
    return step.require === false ? true : { ok: false, reason: "missing_soul" };
  }
  const soulEntries = (context.card.soul || []).map((card, index) => ({
    card,
    index,
    owner: context.owner,
    source: "soul",
    note: `${context.card.name}のソウル`,
  }));
  const selected =
    soulEntries.length > amount
      ? await chooseCardEntries(soulEntries, {
          title: `${context.card.name}のソウル選択`,
          lead: `ドロップゾーンに置くソウルを${amount}枚選んでください。`,
          min: amount,
          allowCancel: false, // T2: 解決途中の必須選択は強制（キャンセル不可）
          max: amount,
          forceDialog: true,
          promptSeat: context.owner, // 能力主体の席へ（CPU対戦/権威サーバの誤配送防止）
          purpose: "cost",
        })
      : soulEntries.slice(0, amount);
  const movedCards = removePileEntries(context.card.soul || [], selected || []);
  context.player.drop.push(...movedCards);
  if (step.log !== false) {
    addLog(`${context.card.name}のソウルから${movedCards.map((card) => card.name).join("、")}をドロップゾーンに置きました。`);
  }
  // E1/F2: 自ソウルをドロップ（自身は場に残る）→ soulCardDropped。
  queueSoulCardDroppedTriggers(context.card, context.owner, movedCards.length);
  return true;
}

function moveSoulToDropForScript(step, context) {
  const movedCards = context.card?.soul?.splice(0) || [];
  context.player.drop.push(...movedCards);
  context.movedToDrop ||= [];
  context.movedToDrop.push(...movedCards);
  if (movedCards.length > 0 && step.log !== false) {
    addLog(`${context.card.name}のソウルを全てドロップゾーンに置きました。`);
  }
  // E1/F2: ソウル全落とし（自身は場に残る）→ soulCardDropped（下の自壊で離場したら発火時再検証で不発）。
  queueSoulCardDroppedTriggers(context.card, context.owner, movedCards.length);
  maybeDropSetWhenSoulEmpty(context.card, context.owner); // 設置のソウル切れ自壊（H-BT04/0025）
  return true;
}

// 発生源カードのソウルを全て持ち主のゲージに置く（THE チームワーク「残りのソウル全てをゲージに置く」）。
function moveSoulToGaugeForScript(step, context) {
  const movedCards = context.card?.soul?.splice(0) || [];
  context.player.gauge.push(...movedCards);
  queueGaugePlacedTriggers(context.owner, movedCards);
  if (movedCards.length > 0 && step.log !== false) {
    addLog(`${context.card.name}のソウルを全てゲージに置きました。`);
  }
  return true;
}

// 選択(var)した場のカードを【スタンド】する（used=false）。restSelected の対。
function standSelectedForScript(step, context) {
  const stoodEntries = []; // E9: レスト→スタンドへ実際に遷移したカードのみブロードキャスト対象
  for (const entry of scriptSelection(step, context)) {
    if (!entry.card) {
      continue;
    }
    const slot = findFieldCardSlot(entry.card);
    if (slot) {
      const live = state.players[slot.owner].field[slot.zone];
      // Z14(g)(S-UB-C03/0038): そのターン中スタンド不可＋E-XU4(0043): アタックフェイズ中の継続スタンド不可はスキップ。
      if (live && standRestrictedNow(live)) {
        addLog(`${live.name}はスタンドできません。`);
      } else if (live) {
        if (live.used) {
          stoodEntries.push({ owner: slot.owner, zone: slot.zone, card: live, cause: makeEffectCause(context, slot.owner) });
        }
        live.used = false;
        if (step.log !== false) {
          addLog(`${live.name}を【スタンド】しました。`);
        }
      }
    }
  }
  queueStandTriggers(stoodEntries); // E9（複数枚も1チェーンで逐次発火）
  return true;
}

// 選択(var)したカードが filter に一致するかで then/else を分岐する（『変身』しているなら等）。
async function ifSelectionMatchesForScript(step, context) {
  const selected = scriptSelection(step, context);
  const matches = selected.some((entry) => entry.card && matchesCardFilter(entry.card, step.filter || {}));
  const branch = matches ? step.then : step.else;
  if (!Array.isArray(branch) || branch.length === 0) {
    return true;
  }
  return executeAbilityScript(branch, context);
}

// 選択(var)したカード群を、別の選択(soulOfVar)した場のカードのソウルに入れる。
function moveSelectedToSelectedSoulForScript(step, context) {
  // soulOfVar:"$self" は発生源カード自身のソウルへ（「デッキから選んでこのカードのソウルに入れる」H-PP01/0006 等）。
  // $self は場にいる時のみ有効（コストで場を離れた後に見えないソウルへ吸い込む事故を防ぐ）。
  const selfHost = step.soulOfVar === "$self" && findFieldCardSlot(context.card) ? context.card : null;
  const host = step.soulOfVar === "$self" ? selfHost : scriptSelection({ var: step.soulOfVar }, context)[0]?.card;
  if (!host) {
    addLog(step.emptyMessage || `${context.card.name}でソウルの行き先がありません。`);
    return step.require === false ? true : { ok: false, reason: "no_soul_host" };
  }
  const movedEntries = takeScriptSelectionCards(scriptSelection(step, context));
  host.soul ||= []; // 0枚選択時も従来通りソウル配列を初期化しておく（挙動不変）。
  movedEntries.forEach((entry) => {
    putCardsToSoulWithTrigger(host, entry.owner ?? context.owner, [entry.card], entry.source || "field", {
      faceDown: Boolean(step.faceDown), // E-Y1(奇襲): 「裏向きで」ソウルに入れる
    });
  });
  if (movedEntries.length > 0 && step.log !== false) {
    // E-Y1(奇襲): 裏向き挿入は表情報(カード名)を addLog に出さない（相手席/観戦へ log は伏せられず配信される＝
    // シード非漏洩と同じ思想）。枚数とホスト名（場の公開カード）のみ記す。
    addLog(
      step.faceDown
        ? `${movedEntries.length}枚を裏向きで${host.name}のソウルに入れました。`
        : `${movedEntries.map((entry) => entry.card.name).join("、")}を${host.name}のソウルに入れました。`,
    );
  }
  return true;
}

// デッキの上から amount 枚を、選択(var)した場のカードのソウルに（裏向きで）入れる。
function putTopDeckToSelectedSoulForScript(step, context) {
  const host = scriptSelection(step, context)[0]?.card;
  if (!host) {
    return step.require === false ? true : { ok: false, reason: "no_soul_host" };
  }
  const player = state.players[step.controller === "opponent" ? 1 - context.owner : context.owner];
  const amount = step.amount || 1;
  host.soul ||= [];
  const moved = [];
  for (let index = 0; index < amount; index += 1) {
    const card = player.deck.pop();
    if (card) {
      host.soul.push(card);
      moved.push(card);
    }
  }
  if (moved.length > 0) {
    moved.forEach((card) => queueEnteredSoulTriggers(card, state.players.indexOf(player), "deck", host)); // enteredSoul（デッキから）
    queueSoulCardAddedTriggers(host, state.players.indexOf(player), moved.length, moved[0]); // E-XB24
  }
  if (step.faceDown) {
    markSoulCardsFaceDown(moved, host); // E-Y1(奇襲): 「裏向きで」
  }
  if (moved.length > 0 && step.log !== false) {
    addLog(`デッキの上から${moved.length}枚を${host.name}のソウルに入れました。`);
  }
  if (player.deck.length === 0) {
    declareDeckLoss(player);
  }
  return true;
}

// FE3(X-BT01/0035 眼の妖 阿欲): デッキ上 count 枚を見て、その中の max 枚までを（裏向きで）選択済みホスト(var)の
// ソウルへ入れ、残りをデッキの下へ置く。「見る/選ぶ」は所有者のみ（promptSeat=owner）で秘匿を担保し、
// faceDown 選択札は markSoulCardsFaceDown で裏向き・ログに名前を出さない。「デッキの下へ好きな順」は
// lookTopSelectToBottomRestToTop(15-ability-effects.js) 同様 unshift 順の近似（順序選択は省略・残差）。
async function lookTopSelectToSelectedSoulRestToBottomForScript(step, context) {
  const host = scriptSelection(step, context)[0]?.card;
  if (!host) {
    return step.require === false ? true : { ok: false, reason: "no_soul_host" };
  }
  const player = state.players[step.controller === "opponent" ? 1 - context.owner : context.owner];
  const owner = state.players.indexOf(player);
  const count = step.count || 1;
  const revealed = [];
  for (let index = 0; index < count && player.deck.length > 0; index += 1) {
    revealed.push(player.deck.pop());
  }
  if (revealed.length > 0) {
    const wantMax = Math.min(step.max || 1, revealed.length);
    const picked = await chooseCardEntries(
      revealed.map((card) => ({ card, owner })),
      {
        title: step.title || context.card?.name || "効果",
        lead: step.lead || `${host.name}のソウルに入れるカードを${wantMax}枚まで選んでください（残りはデッキの下へ）。`,
        min: 0,
        max: wantMax,
        forceDialog: true,
        promptSeat: owner,
        purpose: "search",
      },
    );
    const toSoul = (picked || []).map((entry) => entry.card);
    const soulSet = new Set(toSoul.map((card) => card.instanceId));
    const rest = revealed.filter((card) => !soulSet.has(card.instanceId));
    if (toSoul.length > 0) {
      host.soul ||= [];
      host.soul.push(...toSoul);
      toSoul.forEach((card) => queueEnteredSoulTriggers(card, owner, "deck", host)); // enteredSoul（デッキから）
      queueSoulCardAddedTriggers(host, owner, toSoul.length, toSoul[0]); // E-XB24
      if (step.faceDown) {
        markSoulCardsFaceDown(toSoul, host); // E-Y1(奇襲): 「裏向きで」（秘匿・名前を伏せる）
      }
      addLog(
        step.faceDown
          ? `${toSoul.length}枚を裏向きで${host.name}のソウルに入れました。`
          : `${toSoul.map((card) => card.name).join("、")}を${host.name}のソウルに入れました。`,
      );
    }
    // 残りをデッキの下へ（top=末尾/pop・bottom=先頭/unshift。「好きな順」は unshift 順で近似）。
    rest.forEach((card) => player.deck.unshift(card));
    queueDeckBottomPlacedTriggers(owner, rest); // E-XB18: scry 残りをデッキ下
    if (rest.length > 0) {
      addLog(`残りの${rest.length}枚をデッキの下に置きました。`);
    }
  }
  if (player.deck.length === 0) {
    declareDeckLoss(player);
  }
  return true;
}

// E-XV1(X-UB02/0018 ブレイブマシン格納庫 / 0030 制服仕事人 アサシンフリル): 事前選択した「場のカード」(var/hostVar)
// のソウルへ、デッキの上から count 枚を「見て」amount 枚まで入れ、残りを restTo（"gauge"|"drop"）へ置く。
//   ・lookTopSelectToSelectedSoulRestToBottom（残り＝デッキ下 固定・表向き固定）の兄弟。相違点は
//     (1) 残りの行き先が restTo で選べる（0018=ゲージ／0030=ドロップ）
//     (2) faceChoice=true でソウルへ入れる各札を owner が表向き/裏向きで選べる（0030「表向きか裏向きで」）。
//   ・「見る」＝秘匿（owner のみ開示・promptSeat=owner）。T13 精神で state.log に見たカード名は出さない
//     （公開ソウル札＝表向きは既にソウルで両席可視になるので名前ログ可。裏向き＝秘匿はカード名を出さない。
//      残りは行き先に依らず枚数のみログ＝lookTopSelectToSoulRestToDrop と同規約）。
//   ・pop 中の宙吊り最小（既存 lookTop 系の作法）＝revealed をクロージャに保持し、選別後に即ソウル/ゲージ/ドロップへ移す。
async function lookTopSelectToSelectedSoulRestForScript(step, context) {
  const host = scriptSelection({ var: step.hostVar || step.var }, context)[0]?.card;
  if (!host) {
    return step.require === false ? true : { ok: false, reason: "no_soul_host" };
  }
  const player = state.players[step.controller === "opponent" ? 1 - context.owner : context.owner];
  const owner = state.players.indexOf(player);
  const count = step.count || 1;
  const restTo = step.restTo === "gauge" ? "gauge" : "drop"; // 既定 drop（0030）。0018 は "gauge"。
  const revealed = [];
  for (let index = 0; index < count && player.deck.length > 0; index += 1) {
    revealed.push(player.deck.pop());
  }
  if (revealed.length > 0) {
    const wantMax = Math.min(step.amount || 1, revealed.length);
    const picked = await chooseCardEntries(
      revealed.map((card) => ({ card, owner })),
      {
        title: step.title || context.card?.name || "効果",
        lead:
          step.lead ||
          `${host.name}のソウルに入れるカードを${wantMax}枚まで選んでください（残りは${restTo === "gauge" ? "ゲージ" : "ドロップゾーン"}へ）。`,
        // 既定は min:0（「N枚まで」＝任意・0018）。minAmount 指定時のみ強制選択（「N枚を…入れ」＝0030）。
        // 候補（見た枚数）が minAmount 未満なら wantMax でクランプ＝候補0なら上の if(revealed.length>0) で本ブロック自体に入らず空許可。
        min: step.minAmount ? Math.min(step.minAmount, wantMax) : 0,
      allowCancel: !step.minAmount, // T2: 「N枚を…入れ」（minAmount）は強制。「まで」は選ばなくてよい
        max: wantMax,
        forceDialog: true,
        promptSeat: owner, // 「見る」＝能力主体の席のみへ開示（秘匿・誤配送防止）
        purpose: "search",
      },
    );
    const toSoul = (picked || []).map((entry) => entry.card);
    const soulSet = new Set(toSoul.map((card) => card.instanceId));
    const rest = revealed.filter((card) => !soulSet.has(card.instanceId));
    for (const soulCard of toSoul) {
      // faceChoice=true（0030）: 表向き/裏向きを owner に確認。裏向き＝秘匿（markSoulCardsFaceDown＝viewFor が
      //   所有者以外へ伏せる／ソウル→ドロップで公開時に解除）。faceChoice 未指定は表向き固定（0018）。
      let faceDown = false;
      if (step.faceChoice) {
        faceDown = !(await confirmChoiceAsync(
          owner,
          `${context.card?.name || "効果"}: ${host.name}のソウルに表向きで入れますか？（いいえ＝裏向き）`,
          { yesLabel: "表向き", noLabel: "裏向き", purpose: "search" },
        ));
      }
      putCardsToSoulWithTrigger(host, owner, [soulCard], "deck", { faceDown });
      addLog(
        faceDown
          ? `デッキの上から1枚を裏向きで${host.name}のソウルに入れました。`
          : `${soulCard.name}を${host.name}のソウルに入れました。`,
      );
    }
    if (rest.length > 0) {
      if (restTo === "gauge") {
        // ゲージは伏せ札（hidden pile）＝lookTopSelectToGaugeRestToTop と同様に gaugePlaced 誘発は起こさず枚数のみログ。
        rest.forEach((card) => player.gauge.push(card));
        noteGaugePlaced(owner, rest.length); // E-XB12: 伏せ札ゲージも「置かれた」ターン記帳（gaugePlaced 誘発は従来どおり非発火）
        addLog(`残りの${rest.length}枚をゲージに置きました。`);
      } else {
        // ドロップ（公開）へ。movedToDrop/deckMilled 誘発つき（lookTopSelectToSoulRestToDrop と同規約・枚数のみログ）。
        putCardsToDropWithTrigger(player, owner, rest, "deck", { cause: makeEffectCause(context, owner) });
        addLog(`残りの${rest.length}枚をドロップゾーンに置きました。`);
      }
    }
  }
  if (player.deck.length === 0) {
    declareDeckLoss(player);
  }
  return true;
}

// X4(D-BT01/0045): デッキから filter 一致カードを amount 枚まで選び、選択済みホスト(var)のソウルへ入れ、
// デッキをシャッフルする（「デッキから『剣星機 J・スラスター』1枚までをそのカードのソウルに入れ、シャッフル」）。
async function searchDeckToSelectedSoulForScript(step, context) {
  const host = step.var ? scriptSelection(step, context)[0]?.card : context.hostCard || context.card;
  if (!host) {
    return step.require === false ? true : { ok: false, reason: "no_soul_host" };
  }
  const player = state.players[step.controller === "opponent" ? 1 - context.owner : context.owner];
  const owner = state.players.indexOf(player);
  const candidates = player.deck
    .map((card) => ({ card, owner }))
    .filter((entry) => matchesCardFilter(entry.card, step.filter || {}));
  const wanted = step.amount || 1;
  if (candidates.length > 0) {
    const picked = await chooseCardEntries(candidates, {
      title: `${context.card?.name || "効果"}のデッキサーチ`,
      lead: `${host.name}のソウルに入れるカードを${wanted}枚まで選んでください。`,
      min: step.require === true ? Math.min(wanted, candidates.length) : 0,
      allowCancel: step.require !== true, // T2: 必須サーチは強制（キャンセル不可）
      max: wanted,
      forceDialog: true,
      promptSeat: owner,
      purpose: "search",
    });
    host.soul ||= [];
    for (const entry of picked || []) {
      const deckIndex = player.deck.indexOf(entry.card);
      if (deckIndex >= 0) {
        player.deck.splice(deckIndex, 1);
        host.soul.push(entry.card);
        queueEnteredSoulTriggers(entry.card, state.players.indexOf(player), "deck", host); // enteredSoul（デッキから）
        queueSoulCardAddedTriggers(host, state.players.indexOf(player), 1, entry.card); // E-XB24
        if (step.faceDown) {
          markSoulCardsFaceDown([entry.card], host); // E-Y1(奇襲): 「裏向きで」
          // 裏向きは表情報(カード名)を log に出さない（秘匿）。
          addLog(`デッキから1枚を裏向きで${host.name}のソウルに入れました。`);
        } else {
          addLog(`デッキから${entry.card.name}を${host.name}のソウルに入れました。`);
        }
      }
    }
  }
  if (step.shuffle !== false) {
    shuffleInPlace(player.deck);
    addLog(`${player.name}はデッキをシャッフルしました。`);
  }
  if (player.deck.length === 0) {
    declareDeckLoss(player);
  }
  return true;
}

// 発生源カード自身を取り出す（必殺技/呪文は解決前にドロップへ置かれているため drop から、設置等は場から）。
function takeSelfFromDropOrField(context) {
  const player = context.player;
  const dropIndex = player.drop.findIndex((c) => c.instanceId === context.card.instanceId);
  if (dropIndex >= 0) {
    return player.drop.splice(dropIndex, 1)[0];
  }
  const slot = findFieldCardSlot(context.card);
  if (slot) {
    return detachFieldCardForMove(slot.owner, slot.zone, context.card);
  }
  return null;
}

// このカード自身を持ち主のゲージに置く（暗黒葬「このカードをゲージに置く」等）。
function putSelfToGaugeForScript(step, context) {
  let card = takeSelfFromDropOrField(context);
  if (!card) {
    // R17(E-XB21): メインフェイズ魔法/必殺技の解決中(resolvePendingSpell 07-actions-turn.js)は、カードが
    // action.card に保持されていて drop にも field にも無い。従来はここで静かに不発し、カードがゲージではなく
    // 解決後の自動ドロップ積み(07:1148-1150)でドロップへ落ちていた（出荷済み bf-h-eb01-0056 暗黒葬・
    // X-BT03/0024 ヘブンズ・ギフトが同症状）。保持中の自身をゲージへ移し、cardMoved で二重積み/ドロップ落ちを
    // 抑止する（returnSelfToHand(15:1573-1576)/moveSelfToSelectedSoul(14) と同型のフォールバック）。
    card = context.card;
    if (!card) {
      return true;
    }
  }
  const selfPlayer = context.player || state.players[context.owner];
  selfPlayer.gauge.push(card);
  // 自身移動系は解決後の二重ドロップ積みを防ぐため常に cardMoved を立てる（moveSelfToSelectedSoul と同作法。
  // 【対抗】即時解決経路(card は drop 経由)でも既にゲージへ移した後なので false のままより安全）。
  context.cardMoved = true;
  queueGaugePlacedTriggers(context.owner, [card]);
  if (step.log !== false) {
    addLog(`${card.name}をゲージに置きました。`);
  }
  return true;
}

// このカード自身を、選択(var)した場のモンスターのソウルに入れる。
function moveSelfToSelectedSoulForScript(step, context) {
  const host = scriptSelection(step, context)[0]?.card;
  if (!host) {
    return step.require === false ? true : { ok: false, reason: "no_soul_host" };
  }
  // ホストは必ず「場のカード」でなければならない。本 op を使う全カードの印字は例外なく
  //「君の**場の**〜のソウルに入れる」であり、場に出ていないカードのソウルという置き場は存在しない。
  // 実害の再現(第14回メカレビュー): D-CBT/0019 流星機 ドラグソラールは『ドロップの《ネオドラゴン》か《星》の
  // サイズ3を1枚まで【コールコスト】を払ってコールし、このカードをそのモンスターのソウルに入れる』。
  // 「1枚まで」なのでコールしない/できない（空きゾーン無し・コスト不足）分岐があり、その時 選択変数には
  // ドロップに残ったままのカードが入っている。ガードが無いと自分自身をドロップのカードのソウルへ入れてしまい、
  // ドロップ枚数にも数えられずドロップ回収もできない＝実質ゲーム外へ消える（保存則違反として検出）。
  // 同型は X2-BT01/0014 デュエルズィーガー“センチュリオン”（手札からコール）にもある。
  // require:false（＝「〜してよい」「1枚まで」）なら黙って不発、必須指定なら不成立にする。
  if (!findFieldCardSlot(host)) {
    return step.require === false ? true : { ok: false, reason: "soul_host_not_on_field" };
  }
  const fromZone = findFieldCardSlot(context.card) ? "field" : "drop";
  let card = takeSelfFromDropOrField(context);
  if (!card) {
    // レビュー修正(D-BT01/0034): メインフェイズ魔法の解決中はカードが action.card に保持されており
    // ドロップにも場にも無い。保持中のカード自身をソウルへ移し、cardMoved で解決後のドロップ積みを抑止する
    // （黙って不発にしない。moveSelfToBuddyZoneFaceDown と同型）。
    card = context.card;
    if (!card) {
      return true;
    }
    context.cardMoved = true;
  }
  if (card.instanceId === context.card?.instanceId) {
    context.cardMoved = true;
  }
  putCardsToSoulWithTrigger(host, context.owner, [card], fromZone, { faceDown: Boolean(step.faceDown) });
  if (step.log !== false) {
    // E-Y1(奇襲): 裏向き挿入は名前を伏せる（このカード自身の移動なので通常は表向きだが、faceDown 指定に追従）。
    addLog(
      step.faceDown
        ? `1枚を裏向きで${host.name}のソウルに入れました。`
        : `${card.name}を${host.name}のソウルに入れました。`,
    );
  }
  return true;
}

async function payCardCostForScriptSelection(step, context) {
  const entry = scriptSelection(step, context)[0];
  if (!entry?.card) {
    addLog(`${context.card.name}のコストを支払うカードを選んでください。`);
    return { ok: false, reason: "missing_cost_card" };
  }
  // MR15-1 の安全網: コール用コストは「コールできる時」だけ払う。候補フィルタで弾いているので通常は
  // ここへ来ないが、選択後に盤面が変わって条件を失う経路（対抗の解決を挟む等）でも
  // 「コストだけ払ってコール拒否」にならないよう、支払い直前にもう一度見る。
  if ((step.purpose || "call") === "call" && !canCallCardNow(entry.owner ?? context.owner, entry.card, scriptCallOptionsFor(step, context))) {
    addLog(`${entry.card.name}は今コールできないため、コールコストを支払いません。`);
    return { ok: false, reason: "cannot_call_now" };
  }
  const player = state.players[entry.owner ?? context.owner];
  const payment = await payCardCostWithSelection(player, entry.card, step.purpose || "call", entry.card, {
    sourceCard: entry.card,
    callFromZone: entry.source, // E-XU3: コール元ゾーン（drop/soul/deck 等）を軽減判定へ橋渡し
  });
  if (!payment.ok) {
    addLog(payment.reason);
    return { ok: false, reason: payment.reason };
  }
  return true;
}

// 共通: 選択したカード(ドロップ等)を、その種別に応じて「正しく使う」。
//   アイテム → 装備(equipCost を払い equipCardDirect: 装備変更/着任/装備時誘発も通る)
//   『設置』を持つ魔法/必殺技 → 設置ゾーンへ配置(castCost を払い placeSetSpellDirect)
//   それ以外の魔法/必殺技 → その能力を即時解決(useSelectedCardAbility にフォールバック)
// step.payCost:false でコスト支払いを省略可。例: ヴォータンシャドウ(ドロップから装備/設置)。
// 選んだカードを「アイテムとして装備」する（搭乗/ライドアウト）。モンスターでも装備可。
// 別カードがデッキ/手札から特定モンスターを装備させる『搭乗』(カードバーン→アルティメット・カードバーン等)に使う。
async function equipSelectedAsItemForScript(step, context) {
  const entry = scriptSelection(step, context)[0];
  if (!entry?.card) {
    return step.require === false ? true : { ok: false, reason: "missing_equip_card" };
  }
  const owner = entry.owner ?? context.owner;
  const player = state.players[owner];
  const card = entry.card;
  // カードフラグ equipOnlyViaSource:[カード名…]: 「このカードは「X」の【起動】以外で『変身』できない／場に出せない」。
  // 他カードの効果でこのカードを変身/搭乗させる経路では、発生源(context.card)の名前がリストに無ければ装備しない
  // （バンテージ仮面 D-EB02/0004 の破壊時変身で鉄の守護神 カーディアン等を出せない）。フラグ無しは従来どおり。
  if (
    Array.isArray(card.equipOnlyViaSource) &&
    !card.equipOnlyViaSource.some((name) => context.card && matchesCardFilter(context.card, { name }))
  ) {
    addLog(`${card.name}は「${card.equipOnlyViaSource.join("」か「")}」の【起動】以外で『変身』『搭乗』できません。`);
    return step.require === false ? true : { ok: false, reason: "equip_source_restricted" };
  }
  // payCost:true の『変身』(EB01/0060 エマージェンシー・トランス！): 選んだカードの『変身』能力のコストを払ってから装備する。
  // step.payCost 未指定(既定)は搭乗/ライドアウト(BT01/0037 カードバーン等)としてコスト無支払いで従来通り。
  if (step.payCost) {
    const henshinAbility =
      (card.abilities || []).find(
        (a) => a.kind === "activated" && a.fromHandOnly && (a.effects || []).some((e) => e.op === "equipSelf"),
      ) ||
      (card.abilities || []).find(
        (a) => a.kind === "activated" && (a.effects || []).some((e) => e.op === "equipSelf"),
      );
    if (henshinAbility?.cost?.length) {
      const payment = await payStructuredCostWithSelection(player, henshinAbility.cost, {
        sourceCard: card,
        selectedCard: card, // 装備するカード自身をコスト（手札捨て等）に使わせない
      });
      if (!payment.ok) {
        addLog(payment.reason);
        return { ok: false, reason: payment.reason };
      }
    }
  }
  // stackOnVar: 選んだ『搭乗』中のカード（変数）の上に重ねて搭乗する（旧アイテムとそのソウルはこのカードのソウルへ。
  // 獣神 エレファルシオン X-UB02/0024）。重ね先が自分の装備枠に居なければ装備しない。
  const stackOn = step.stackOnVar ? scriptSelection({ var: step.stackOnVar }, context)[0]?.card : null;
  if (step.stackOnVar && !(stackOn && itemZones.some((zone) => player.field[zone]?.instanceId === stackOn.instanceId))) {
    addLog(`${card.name}を重ねる『搭乗』しているカードが場にありません。`);
    return step.require === false ? true : { ok: false, reason: "missing_stack_on_item" };
  }
  takeScriptSelectionCards([entry]); // ソース(デッキ/手札/場)から取り除く
  // E-XB53: step.allowExtra は主枠を奪わず追加枠へ並存装備（0062 の《英雄》2枚同時装備）。既定は従来どおり主枠装備。
  await equipCardDirect(player, card, { byEffect: true, allowExtra: Boolean(step.allowExtra), stackOn }); // currentType="item" 化して装備（装備変更/装備時誘発も通る）
  return true;
}

async function useSelectedCardForScript(step, context) {
  const entry = scriptSelection(step, context)[0];
  if (!entry?.card) {
    addLog(`${context.card.name}で使うカードを選んでください。`);
    return { ok: false, reason: "missing_use_card" };
  }
  const owner = entry.owner ?? context.owner;
  const player = state.players[owner];
  const card = entry.card;
  const type = effectiveCardType(card);
  const payCost = step.payCost !== false;
  if (type === "item") {
    if (card.equipConditions && !checkCardConditions(card.equipConditions, owner, { card })) {
      addLog(`${card.name}の装備条件を満たしていません。`);
      return { ok: false, reason: "equip_conditions" };
    }
    if (payCost) {
      const payment = await payCardCostWithSelection(player, card, "equip", card);
      if (!payment.ok) {
        addLog(payment.reason);
        return { ok: false, reason: "cannot_pay_equip" };
      }
    }
    const takenItem = takeScriptSelectionCards([entry]);
    // 非同期誘発レース: 上の await payCardCostWithSelection 中に、対象カードが別経路で元ゾーンを
    // 離れることがある（例: fuzzer seed340「煉獄騎士団 グラッジアロー」の破壊時装備が、AIの通常装備
    // 宣言=beginPendingAction と同フレームで走り、先に手札から抜かれる）。stale 参照のまま
    // equipCardDirect すると field.item に既存の同一カードがあると見なされて dropFieldCardByRule で
    // ドロップへ落とし、再度 field.item へ置くため二重存在（instanceId 重複・保存則破れ）になる。
    // 取り出せなかった＝既に別経路が確保済みなので装備を中止する（equipItem/callMonster の !card 同型ガード）。
    if (takenItem.length === 0) {
      addLog(`${card.name}が見つからないため、装備を中止しました。`);
      return { ok: false, reason: "use_card_gone" };
    }
    await equipCardDirect(player, takenItem[0].card, { byEffect: true });
    return true;
  }
  if ((type === "spell" || type === "impact") && hasKeyword(card, "set")) {
    const zone = firstEmptySetZone(player); // rule-call-11: 設置の枚数に上限なし
    if (card.uniqueSet && setZones.some((candidate) => player.field[candidate]?.name === card.name)) { // レビュー修正(D-BT01/0066): 同名制限
      addLog(`${card.name}はすでに配置されています。`);
      return { ok: false, reason: "already_set" };
    }
    if (
      (player.setLockedIdsThisTurn || []).includes(card.id) ||
      (player.setLockedNamesThisTurn || []).includes(card.name) // audit2(b010-2): 名前単位ロック
    ) {
      addLog(`${card.name}はそのターン中は設置できません。`);
      return { ok: false, reason: "set_locked_this_turn" };
    }
    if (payCost) {
      const payment = await payCardCostWithSelection(player, card, "cast", card);
      if (!payment.ok) {
        addLog(payment.reason);
        return { ok: false, reason: "cannot_pay_cast" };
      }
    }
    const takenSet = takeScriptSelectionCards([entry]);
    // 同上の非同期誘発レースガード（設置版）。cost 支払いの await 中に対象が元ゾーンを離れていたら
    // stale 参照での二重配置を避けて中止する。
    if (takenSet.length === 0) {
      addLog(`${card.name}が見つからないため、配置を中止しました。`);
      return { ok: false, reason: "use_card_gone" };
    }
    await placeSetSpellDirect(player, takenSet[0].card, zone);
    return true;
  }
  // 通常の魔法/必殺技は能力を即時解決（既存挙動）
  return useSelectedCardAbilityForScript(step, context);
}

async function useSelectedCardAbilityForScript(step, context) {
  const entry = scriptSelection(step, context)[0];
  if (!entry?.card) {
    addLog(`${context.card.name}で使うカードを選んでください。`);
    return { ok: false, reason: "missing_selected_ability_card" };
  }
  const usedAbility = (entry.card.abilities || []).find((ability) => {
    if (!canUseAbilityFromScriptSelection(ability, entry)) {
      return false;
    }
    const timing = state.pendingAttack || state.pendingAction ? "counter" : state.phase;
    return abilityTimingIncludes(ability, timing) && checkAbilityConditions(ability, context.owner, {
      ...context,
      card: entry.card,
      // ソウルの秘剣/忍法を使わせているホスト（絶命陣/忍び巻物）を渡す。
      // hostMatches 条件（「秘剣 絶命陣」のソウルにあるなら等）がホストを判定できるようにする。
      hostCard: context.card,
      ability,
    });
  });
  if (!usedAbility) {
    addLog(`${entry.card.name}は現在のタイミングで使える能力がありません。`);
    return { ok: false, reason: "selected_card_ability_unusable" };
  }
  const target = usedAbility.target ? await chooseAbilityTarget(entry.card, usedAbility, context.owner, { allowCancel: false }) : null; // T2: 効果の途中＝強制
  if (usedAbility.target && !target) {
    return { ok: false, reason: "selected_card_ability_missing_target" };
  }
  const costSteps = adjustedAbilityCostSteps(context.player, entry.card, usedAbility);
  const payment = await payStructuredCostWithSelection(context.player, costSteps, {
    sourceCard: entry.card,
    selectedCard: entry.card,
  });
  if (!payment.ok) {
    addLog(payment.reason);
    return { ok: false, reason: payment.reason };
  }
  const moved = takeScriptSelectionCards([entry]);
  const usedCard = moved[0]?.card || entry.card;
  const bodyContext = {
    ...context,
    card: usedCard,
    hostCard: context.card,
    ability: usedAbility,
    target,
    cardMoved: false,
  };
  await executeAbilityBody(bodyContext);
  // moveSelfToTargetSoul/equipSelf 等で自身が別ゾーンへ移った札はドロップに戻さない(二重存在の防止。上の top-deck 版と同型)。
  if (!bodyContext.cardMoved) {
    context.player.drop.push(usedCard);
  }
  addLog(`${context.card.name}の効果で${usedCard.name}を使いました。`);
  return true;
}

function canUseAbilityFromScriptSelection(ability, entry = {}) {
  if (!ability) {
    return false;
  }
  if (["spell", "impact"].includes(ability.kind)) {
    return !ability.fromFieldOnly;
  }
  if (ability.kind !== "activated") {
    return false;
  }
  if (entry.source === "hand") {
    return Boolean(ability.fromHandOnly);
  }
  if (entry.source === "soul") {
    return Boolean(ability.fromSoulOnly);
  }
  return false;
}

async function useTopDeckCardIfMatchesElseBottomForScript(step, context) {
  const owner = scriptOwnersForController(step.controller || "self", context.owner)[0];
  const player = state.players[owner];
  const topCard = player.deck.pop();
  if (!topCard) {
    declareDeckLoss(player);
    return step.require === false ? true : { ok: false, reason: "deck_empty" };
  }
  if (!matchesCardFilter(topCard, step.filter || {})) {
    player.deck.unshift(topCard);
    queueDeckBottomPlacedTriggers(owner, [topCard]); // E-XB18: トップ確認→デッキ下戻し
    addLog(`${context.card.name}で確認した${topCard.name}をデッキの下に置きました。`);
    return true;
  }
  const ability = (topCard.abilities || []).find((candidate) =>
    ["spell", "impact"].includes(candidate.kind) &&
      !candidate.fromFieldOnly &&
      !candidate.fromSoulOnly &&
      abilityTimingIncludes(candidate, state.pendingAttack || state.pendingAction ? "counter" : state.phase) &&
      checkAbilityConditions(candidate, owner, {
        ...context,
        card: topCard,
        ability: candidate,
      }),
  );
  if (!ability) {
    player.deck.unshift(topCard);
    queueDeckBottomPlacedTriggers(owner, [topCard]); // E-XB18: トップ確認→デッキ下戻し
    addLog(`${context.card.name}で確認した${topCard.name}は現在使えないためデッキの下に置きました。`);
    return true;
  }
  if (step.optional) {
    const useIt = await confirmChoiceAsync(owner, `${topCard.name}を使いますか？`, { yesLabel: "使う", noLabel: "使わない", purpose: "use-optional" });
    if (!useIt) {
      player.deck.unshift(topCard);
      queueDeckBottomPlacedTriggers(owner, [topCard]); // E-XB18: トップ確認→デッキ下戻し
      addLog(`${context.card.name}で公開した${topCard.name}を使わずデッキの下に置きました。`);
      return true;
    }
  }
  const target = ability.target ? await chooseAbilityTarget(topCard, ability, owner, { allowCancel: false }) : null; // T2: 効果の途中＝強制
  if (ability.target && !target) {
    player.deck.unshift(topCard);
    queueDeckBottomPlacedTriggers(owner, [topCard]); // E-XB18: トップ確認→デッキ下戻し
    return { ok: false, reason: "top_deck_ability_missing_target" };
  }
  const topContext = {
    ...context,
    card: topCard,
    ability,
    player,
    owner,
    target,
    cardMoved: false,
  };
  await executeAbilityBody(topContext);
  if (!topContext.cardMoved) {
    player.drop.push(topCard);
  }
  markAbilityLimit(owner, topCard, ability);
  addLog(`${context.card.name}の効果で${topCard.name}をコストを払わず使いました。`);
  return true;
}

// pt-fix-d: 上書きコール（overwriteWhenFull）の候補エリアから、発生源のエリア（excludeSourceZone）・
// 先に選んだエリア（excludeZoneVars）・このステップで既にコールしたエリア（usedZones）を除く。
function filterOverwriteCallZones(zoneList, step, context, zoneOwner, usedZones = null) {
  const excluded = new Set(usedZones || []);
  if (step.excludeSourceZone) {
    const slot = findFieldCardSlot(context.card);
    if (slot && slot.owner === zoneOwner) {
      excluded.add(slot.zone);
    }
  }
  (step.excludeZoneVars || []).forEach((name) => {
    const value = context.vars?.[name];
    if (typeof value === "string") {
      excluded.add(value);
    }
  });
  return excluded.size > 0 ? zoneList.filter((zone) => !excluded.has(zone)) : zoneList;
}

async function selectZoneForScript(step, context) {
  const cardEntry = scriptSelection({ var: step.cardVar }, context)[0];
  const card = cardEntry?.card || context.card;
  const zoneOwner = step.controller === "opponent" ? 1 - context.owner : context.owner;
  let zonesToOffer = (step.zones || fieldZones).filter(
    (zone) => !step.emptyOnly || !state.players[zoneOwner].field[zone],
  );
  // overwriteWhenFull: emptyOnly で空きが無いときは使用中のエリアも候補にする（後続 callSelected が元のモンスターを
  // ルール処理でドロップへ置いてコールする＝ver2.05 コールの流れ Q3）。未指定は従来どおり。
  if (zonesToOffer.length === 0 && step.overwriteWhenFull) {
    zonesToOffer = [...(step.zones || fieldZones)];
  }
  // pt-fix-d（オーナー裁定 2026-10-14 (2)・上書きコール）: 使用中のエリアを候補にする時の除外。
  // excludeSourceZone＝発生源カードがいるエリア（「このカードがいるエリア以外に」）、excludeZoneVars＝同じ script で
  // 先に選んだエリア（「別々のエリアに」）。空きエリアだけの候補には元から入らない（使用中のため）。
  zonesToOffer = filterOverwriteCallZones(zonesToOffer, step, context, zoneOwner);
  const selected = await chooseCardEntries(
    zonesToOffer.map((zone) => ({
      card,
      zone,
      owner: zoneOwner,
      note: step.note || `${zoneLabel(zone)}にコール`,
    })),
    {
      title: step.title || `${card.name}のコール先`,
      lead: step.lead || "コールするエリアを選んでください。",
      min: 1,
      max: 1,
      forceDialog: step.forceDialog !== false,
      // 権威サーバ: コール先の選択はコール主体(context.owner)へ往復させる（未指定だと state.active に誤配送）。
      promptSeat: context.owner,
      aiCallZone: zoneOwner === context.owner,
      // T2: 宣言前まで巻き戻せる時だけキャンセル可（selectCards と同基準）。それ以外は強制。
      allowCancel: resolutionCancelAllowed(context),
    },
  );
  const choice = selected?.[0];
  if (!choice) {
    addLog(step.cancelMessage || `${context.card.name}のエリアを選んでください。`);
    return { ok: false, reason: "zone_cancelled" };
  }
  context.vars[step.var] = choice.zone;
  return true;
}

// preventCallFromZone 継続（ゲート・オブ・ドラゴン 0033「君と相手はドロップからサイズ1以下のモンスターをコールできない」）。
// 場札(設置含む)の継続に op:preventCallFromZone があり、fromZone(既定drop)一致・filter一致なら true。
// E5(D-BT03/0072 竜装機デブリスィーパー): 場札の continuous に加えて、ホストのソウル内カードの
// soulContinuous も畳む（星合体「このカードがソウルにあるなら、相手はドロップからコールできない」。
// ソウルから出れば host.soul から外れて自然に解ける）。走査は soulContinuousGrantsOp と同型で、
// 能力無効化・filter・conditions は continuousEffectAppliesFromSoul（filter は「コールされるカード」
// に適用）。controller は "opponent"=ホスト持ち主の相手のコールのみ封じる／"self"=自分のみ／
// 未指定=両者（場側 consumer の既定と同じ）。hostOnly は本 op では非該当（場の対象カードが無い）。
// E-XB3(X-BT02/0068 死地への誘い「相手はドロップゾーンからモンスターをコールできない」): 場 continuous
// 経路も controller を尊重する。従来 fieldRestricted 分岐は effect.controller を一切見ず両者を無条件
// 制限していた（controller 対応は soulContinuous 経路だけ）。ソウル経路と同一解釈で、"opponent"=発生源の
// 相手のコールのみ／"self"=発生源自身のコールのみ／未指定=両者（既存 bf-h-eb03-0033 は controller 無し＝
// 両者制限のまま不変＝後方互換）。sourceOwner は発生源カードの所有者席。
function isCallFromZoneRestricted(owner, card, fromZone) {
  const fieldRestricted = state.players.some((player, sourceOwner) =>
    zones.some((zone) => {
      const source = player.field[zone];
      return (activeContinuousEffects(source) || []).some((effect) => {
        if (effect.op !== "preventCallFromZone") {
          return false;
        }
        const restrictedZone = effect.fromZone || "drop";
        if (restrictedZone !== fromZone) {
          return false;
        }
        if (effect.controller === "opponent" && owner === sourceOwner) {
          return false;
        }
        if (effect.controller === "self" && owner !== sourceOwner) {
          return false;
        }
        return matchesCardFilter(card, effect.filter || {});
      });
    }),
  );
  if (fieldRestricted) {
    return true;
  }
  return state.players.some((player, hostOwner) =>
    zones.some((zone) => {
      const host = player.field[zone];
      return soulContinuousEffects(host, hostOwner).some(({ effect, sourceCard }) => {
        if (effect.op !== "preventCallFromZone") {
          return false;
        }
        if ((effect.fromZone || "drop") !== fromZone) {
          return false;
        }
        // hostFilter: 「《ネオドラゴン》のソウルにあるなら」等、乗っているホスト側の限定（0072）。
        if (effect.hostFilter && !matchesCardFilter(host, effect.hostFilter)) {
          return false;
        }
        if (effect.controller === "opponent" && owner === hostOwner) {
          return false;
        }
        if (effect.controller === "self" && owner !== hostOwner) {
          return false;
        }
        return continuousEffectAppliesFromSoul(effect, card, sourceCard, hostOwner);
      });
    }),
  );
}

// MR15-1: この選択(var)を最終的に消費するコールopが specialCall かどうか。
// specialCall（「相手のターン中でもコールできる」等の特例。E-PR7 等）は候補を選ぶ selectCards ではなく、
// 実際にコールする callSelected 側に書かれているので、候補フィルタからは後続stepを見に行く必要がある。
// 見つからなければ false＝通常のコール制限で判定する（既存の書き方を壊さない安全側）。
const SCRIPT_CALL_OPS = new Set([
  "callSelected", "callSelectedToEmptyZones", "stackCallSelected",
  "callSelfFromHand", "callSelfFromSoul", "callSelfFromDrop",
]);
function scriptCallOptionsFor(step, context) {
  const options = { specialCall: Boolean(step.specialCall), stackCall: false };
  const script = context?.ability?.script;
  if (!Array.isArray(script) || !step.var) {
    return options;
  }
  for (const candidate of script) {
    if (!candidate || !SCRIPT_CALL_OPS.has(candidate.op)) {
      continue;
    }
    if (candidate.var !== step.var && candidate.cardVar !== step.var) {
      continue;
    }
    if (candidate.specialCall) {
      options.specialCall = true;
    }
    // 重ねコールは cap の解放条件が別（raiseImpactCallCap{stackOnly:true}＝ジェムクローン）。
    if (candidate.op === "stackCallSelected") {
      options.stackCall = true;
    }
  }
  return options;
}

// MR15-1: 「そのカードを今コールできるか」の共通述語。コール実行op（callSelected 等）が個別に
// 並べていた3つのゲートと同じ内容を1か所に置き、候補フィルタ（scriptCardMatches の callable）と
// コスト支払い（payCardCostForSelection purpose:"call"）からも同じ判定を引けるようにする。
// ここに無い判定（コール先ゾーン制限・サイズ超過等）は「どこへ出すか」に依存するのでゾーン確定後に見る。
function canCallCardNow(owner, card, options = {}) {
  if (!card) {
    return false;
  }
  if (!impactMonsterCallAllowed(owner, card, { byEffect: true, specialCall: Boolean(options.specialCall), stackCall: Boolean(options.stackCall) })) {
    return false;
  }
  if (turnCallRestrictionBlocks(owner, card)) {
    return false;
  }
  if (isCallCountLimitedThisTurn(owner, card)) {
    return false;
  }
  return true;
}

async function callSelectedForScript(step, context) {
  const entry = scriptSelection(step, context)[0];
  if (!entry?.card) {
    addLog(`${context.card.name}でコールするカードを選んでください。`);
    return { ok: false, reason: "missing_call_card" };
  }
  if ((entry.source || step.from) === "drop" && isCallFromZoneRestricted(entry.owner ?? context.owner, entry.card, "drop")) {
    addLog(`効果により、ドロップゾーンからそのカードをコールできません。`);
    return { ok: false, reason: "call_from_zone_restricted" };
  }
  // 必殺モンスターの共通ゲート: 効果によるコールも「1ターンに1枚・自分のファイナルフェイズのみ」に服する。
  if (!impactMonsterCallAllowed(entry.owner ?? context.owner, entry.card, { byEffect: true, specialCall: Boolean(step.specialCall) })) {
    addLog(`${entry.card.name}は必殺モンスターのため、今はコールできません（1ターンに1枚・自分のファイナルフェイズのみ）。`);
    return { ok: false, reason: "impact_monster_call_restricted" };
  }
  if (turnCallRestrictionBlocks(entry.owner ?? context.owner, entry.card)) {
    addLog(`${entry.card.name}はこのターン、コール制限によりコールできません。`);
    return { ok: false, reason: "turn_call_restricted" };
  }
  // 同名1ターンN枚上限(callLimitPerTurn=トモエ等)は効果コールも通常コールと合算する（第11回メカレビュー）。
  if (isCallCountLimitedThisTurn(entry.owner ?? context.owner, entry.card)) {
    addLog(`${entry.card.name}はこのターン、これ以上コールできません。`);
    return { ok: false, reason: "call_count_limited" };
  }
  const player = state.players[entry.owner ?? context.owner];
  const zone = context.vars[step.zoneVar] || step.zone;
  if (!fieldZones.includes(zone)) {
    addLog(`${context.card.name}のコール先を選んでください。`);
    return { ok: false, reason: "missing_call_zone" };
  }
  // コール先ゾーン制限(センター禁止/cannotCallZones/callZones)は効果コールも服す（第11回メカレビュー）。
  if (isCallZoneBlocked(entry.owner ?? context.owner, entry.card, zone)) {
    addLog(`${entry.card.name}は${zoneLabel(zone)}にコールできません。`);
    return { ok: false, reason: "call_zone_blocked" };
  }
  // E-XU5(X-UB01/0068 仲間を集めろ！): opt-in の対戦ジャンケンゲート。「勝ったら〜コールする」を、選んだ
  // カードを動かす前（コスト未払い・状態未変更）に判定し、勝ち以外（負け/引き分け/キャンセル）は {ok:false} で
  // script を中断する＝カードは元ゾーン（ドロップ等）に残る。乱数/往復は既存 resolveRockPaperScissors の
  // 作法どおり（promptSeat=各席・リプレイ/room 復元決定性・シード非漏洩）。既存 callSelected 使用カードは
  // rockPaperScissors 非保持＝挙動完全不変（オプトイン。effect.rockPaperScissors ゲートは src/15 の単純 effect
  // にのみ効き、専用ディスパッチの本 op には届かなかった＝B7 実測の silent no-op を封じる正規経路）。
  if (step.rockPaperScissors && (await resolveRockPaperScissors(context)) !== "win") {
    addLog(`${context.card.name}のジャンケンに勝てなかったため、${entry.card.name}はコールされませんでした。`);
    return { ok: false, reason: "rps_not_won" };
  }
  // E-XU5: 勝った時のみ【コールコスト】等を支払う（step.payCost:"call"）。支払えなければ中断（カードは元ゾーンに
  // 残る）。callSelectedToEmptyZones/stackCallSelected の step.payCost と同形（callSelected は従来 payCost 非対応＝
  // 既存使用0件・オプトイン。原文の「勝ったら【コールコスト】を払ってコール」の順＝RPS 勝利後に課金）。
  if (step.payCost) {
    const payment = await payCardCostWithSelection(player, entry.card, step.payCost, entry.card, {
      sourceCard: entry.card,
      callFromZone: entry.source, // E-XU3: コール元ゾーンを軽減判定へ橋渡し
    });
    if (!payment.ok) {
      addLog(payment.reason);
      return { ok: false, reason: "call_cost_unpaid" };
    }
  }
  const moved = takeScriptSelectionCards([entry]);
  const calledCard = moved[0]?.card;
  if (!calledCard) {
    addLog(`${context.card.name}で選んだカードが移動できません。`);
    return { ok: false, reason: "call_card_missing" };
  }
  if (player.field[zone]) {
    dropFieldCardByRule(player, zone);
  }
  resetEnteringFieldCardState(calledCard); // 前回場に居た時の一時状態(レスト/バフ/攻撃履歴)を持ち込まない（第13回メカレビュー）
  player.field[zone] = calledCard;
  recordImpactMonsterCall(entry.owner ?? context.owner, calledCard, { byEffect: true });
  recordCardCalledThisTurn(entry.owner ?? context.owner, calledCard); // 同名1ターンN枚上限の計上（第11回メカレビュー）
  applyScriptGrantedKeywords(calledCard, step.grantKeywords || []);
  // 再コール時は前回付与のサイズ上書き(conditionalSize)を必ずリセットしてから、必要な時だけ新たに付与する。
  // （大首領アンノウン0029でコール→破壊→ドロップから別効果で再コールした際に、古いサイズ0を引きずらないため。
  //  破壊時にはクリアしない＝破壊された瞬間のサイズを対抗札等が正しく参照でき、Q827/Q824 も不変。）
  // enforceSizeLimit より前に付与しないと、サイズ0化前の実サイズでサイズ超過と誤判定され発生源が落ちる。
  calledCard.conditionalSize = step.grantConditionalSize
    ? {
        size: step.grantConditionalSize.size ?? 0,
        granterInstanceId: context.card?.instanceId,
        granterName: context.card?.name, // 「<発生源名>が場にいるなら」＝名前基準で在場判定（同名2枚目でも継続）
        // unconditional: 「場から離れるまでサイズN」型（付与元の在場に依存しない。H-PP01/0013）
        unconditional: Boolean(step.grantConditionalSize.unconditional),
      }
    : null;
  // G5(D-EB01/0023): コールしたカードへ「場を離れるまでファイナルフェイズ中にも攻撃できる」を付与。
  if (step.grantFinalPhaseAttack) {
    calledCard.grantedFinalPhaseAttack = true;
  }
  await enforceSizeLimit(player, zone);
  if (step.redirectPendingAttack && state.pendingAttack) {
    state.pendingAttack.targetOwner = entry.owner ?? context.owner;
    state.pendingAttack.targetZone = zone;
    state.pendingAttack.targetType = "monster";
    bindPendingAttackTarget(); // E2: 変更後の攻撃対象の同一性を控え直す
  }
  addLog(`${context.card.name}で${calledCard.name}を${zoneLabel(zone)}にコールしました。`);
  if (step.redirectPendingAttack && state.pendingAttack) {
    addLog(`${context.card.name}の効果で攻撃対象を変更しました。`);
  }
  calledCard.enteredFromZone = entry.source || step.from || null; // 発生元ゾーン記録（enteredFromZoneIn 用。飛雲丸 0056）
  // コールされた＝登場した以上、そのカードの【登場時】と場全体の allyEnter/opponentEnter は必ず放送する
  // （resolveOnEnter は唯一の放送点＝src/07:710 runAllyEnterTriggers）。第13回メカレビュー: opt-in だったため
  // データ側で指定を忘れた15箇所（アイスブレイド・ジョーカー/逆天太陽竜 バルドラゴン/ドラグソラール等）で
  // 登場時誘発が自他とも一切発火しなかった。兄弟の callSelfFromHand/callSelfFromSoul は既に opt-out 形なので統一。
  if (step.resolveOnEnter !== false) {
    await resolveOnEnter(calledCard, player, null, { byEffect: true, enterCauseCard: context.card });
  }
  return true;
}

// E-XV4(X-UB02/0059 エフゴ・アタック): 発生源(君)の効果解決中に、相手が「手札のモンスター１枚を【コールコスト】を
// 払ってコールしてよい」。相手席への往復プロンプト（辞退可・相手がコストを負担）で任意コールを開く。
//   ・promptSeat は一貫して相手席(1 - context.owner)＝相手の手札候補・コール先が発生源側へ漏れない（秘匿）。
//   ・成立時に context.opponentCalledFromHand=true を立てる（後続 ifCondition{op:"opponentCalledFromHand"} が
//     「コールしたら、君はゲージ１を払ってよい。払ったら、このカードを手札に戻す」を chooseBranch+payCost+
//     returnSelfToHand（既存 op・bf-h-pp01-0016 デストラップと同型）で分岐するためのフラグ。lastDestroyed と同作法）。
//   ・辞退／候補なし／コスト不能／コール先なし はいずれも「呼ばれなかった」＝フラグは false のまま no-op。
//   ・乱数不使用＝T13 非漏洩。往復は chooseCardEntries/confirmChoiceAsync/selectZone の既存 seam を通る＝
//     リプレイ記録再生・room 復元で決定的（callSelectedForScript と同じ移動/課金/resolveOnEnter 経路）。
async function opponentMayCallFromHandForScript(step, context) {
  context.opponentCalledFromHand = context.opponentCalledFromHand || false;
  const oppOwner = 1 - context.owner;
  const opp = state.players[oppOwner];
  // 手札の候補（filter・コール可能＝コールコストを支払えるカードに限る）。必殺モンスターの通常コール不可ゲート等も除外。
  const candidateCards = (opp.hand || []).filter((card) => {
    if (!matchesCardFilter(card, step.filter || {})) {
      return false;
    }
    if (!impactMonsterCallAllowed(oppOwner, card, { byEffect: true, specialCall: Boolean(step.specialCall) })) {
      return false; // 必殺モンスターは「1ターン1枚・自ファイナルのみ」＝相手ターンのこの窓では不可
    }
    if (turnCallRestrictionBlocks(oppOwner, card)) {
      return false;
    }
    // 空きゾーンが1つも無ければ（全枠埋まり）コールできない。
    if (!fieldZones.some((zone) => !opp.field[zone])) {
      return false;
    }
    // コールコストを相手が実際に支払えるか（払えないカードは候補から除外＝辞退と同じ）。
    // allowInteractiveSelection: 対話選択型コスト（dropOwnMonster 等＝アーマナイト・デーモンのコールコスト）を、
    // 事前判定で「候補が存在すれば支払い可能」と正しく数える。実支払いは下の payCardCostWithSelection が対話処理する
    // （他2箇所 src/14:833・src/22:362 と同じ規約。第8回メカレビュー: この1箇所だけ欠落し払えるモンスターを誤除外していた）。
    if (step.payCost) {
      const check = canPayCardCost(opp, card, step.payCost, card, {
        callFromZone: "hand",
        allowInteractiveSelection: true,
      });
      if (!check.ok) {
        return false;
      }
    }
    return true;
  });
  if (candidateCards.length === 0) {
    addLog(`${state.players[context.owner].name}の効果: ${opp.name}はコールできるモンスターがいません。`);
    return true; // フラグは false のまま
  }
  // (1) 相手に「コールするか」を確認（辞退可）。promptSeat=相手席。
  const wantsCall = await confirmChoiceAsync(
    oppOwner,
    `${context.card?.name || "効果"}: 手札のモンスター1枚を【コールコスト】を払ってコールしますか？`,
    { yesLabel: "コールする", noLabel: "コールしない", purpose: "call-optional" },
  );
  if (!wantsCall) {
    addLog(`${opp.name}はコールしませんでした。`);
    return true; // 辞退＝フラグ false
  }
  // (2) 相手がコールするカードを選ぶ。
  const pickedCard = await chooseCardEntries(
    candidateCards.map((card) => ({ card, owner: oppOwner, source: "hand", zone: "hand" })),
    {
      title: `${context.card?.name || "効果"}: コールするモンスター`,
      lead: "手札からコールするモンスターを選んでください。",
      min: 1,
      max: 1,
      forceDialog: true,
      promptSeat: oppOwner,
      purpose: "call",
    },
  );
  const chosen = pickedCard?.[0]?.card;
  if (!chosen) {
    addLog(`${opp.name}はコールしませんでした。`);
    return true;
  }
  // (3) コール先ゾーンを相手が選ぶ（空き枠のみ）。
  const emptyZones = fieldZones.filter((zone) => !opp.field[zone]);
  const zoneSel = await chooseCardEntries(
    emptyZones.map((zone) => ({ card: chosen, zone, owner: oppOwner, note: `${zoneLabel(zone)}にコール` })),
    {
      title: `${chosen.name}のコール先`,
      lead: "コールするエリアを選んでください。",
      min: 1,
      max: 1,
      forceDialog: true,
      promptSeat: oppOwner,
      purpose: "call",
    },
  );
  const zone = zoneSel?.[0]?.zone;
  if (!zone || !fieldZones.includes(zone)) {
    addLog(`${opp.name}はコールしませんでした。`);
    return true;
  }
  // (4) 相手が【コールコスト】を支払う（払えなければ中断＝コールされず・フラグ false）。
  if (step.payCost) {
    const payment = await payCardCostWithSelection(opp, chosen, step.payCost, chosen, {
      sourceCard: chosen,
      callFromZone: "hand",
    });
    if (!payment.ok) {
      addLog(payment.reason || `${opp.name}はコールコストを支払えませんでした。`);
      return true;
    }
  }
  // (5) 手札からカードを取り出して場へ置く（callSelectedForScript と同じ移動/上書き/サイズ/enter 経路）。
  const handIndex = opp.hand.findIndex((card) => card.instanceId === chosen.instanceId);
  if (handIndex < 0) {
    return true; // 念のため（コスト支払いで手札が動いた等）
  }
  const [calledCard] = opp.hand.splice(handIndex, 1);
  if (opp.field[zone]) {
    dropFieldCardByRule(opp, zone);
  }
  resetEnteringFieldCardState(calledCard); // 前回場に居た時の一時状態を持ち込まない（第13回メカレビュー）
  opp.field[zone] = calledCard;
  recordImpactMonsterCall(oppOwner, calledCard, { byEffect: true });
  recordCardCalledThisTurn(oppOwner, calledCard); // 同名1ターンN枚上限の計上（第13回メカレビュー: 残り経路）
  calledCard.enteredFromZone = "hand";
  await enforceSizeLimit(opp, zone);
  addLog(`${opp.name}は${calledCard.name}を${zoneLabel(zone)}にコールしました。`);
  // 効果コール＝登場時能力を解決（byEffect）。発生源(君のスペル)は cause ではない＝enterCauseCard 未指定。
  await resolveOnEnter(calledCard, opp, null, { byEffect: true });
  context.opponentCalledFromHand = true;
  return true;
}

// 「【対抗】手札のこのカードをコールする」等、発生源カード自身を場へコールする。
// useHandAbilityAction が起動コスト解決時に使用カードをドロップへ送るため、ドロップ→手札の順で発生源を回収する。
async function callSelfFromHandForScript(step, context) {
  const player = state.players[context.owner];
  const card = context.card;
  if (!card) {
    return { ok: false, reason: "self_missing" };
  }
  const zone = context.vars?.[step.zoneVar] || step.zone;
  if (!fieldZones.includes(zone)) {
    addLog(`${card.name}のコール先を選んでください。`);
    return { ok: false, reason: "missing_call_zone" };
  }
  // 必殺モンスターの共通ゲート（効果による自己コールも制限に服する）。
  if (!impactMonsterCallAllowed(context.owner, card, { byEffect: true, specialCall: Boolean(step.specialCall) })) {
    addLog(`${card.name}は必殺モンスターのため、今はコールできません（1ターンに1枚・自分のファイナルフェイズのみ）。`);
    return { ok: false, reason: "impact_monster_call_restricted" };
  }
  if (turnCallRestrictionBlocks(context.owner, card)) {
    addLog(`${card.name}はこのターン、コール制限によりコールできません。`);
    return { ok: false, reason: "turn_call_restricted" };
  }
  // 登場元: 手札起動(fromHandOnly)は useHandAbilityAction/resolvePendingAbility が本体を先にドロップへ仮置きしてから
  // 解決するため、ドロップに居ても「手札から」のコール。それ以外でドロップに居れば真のドロップ発（紅猩々・ネバッド等）。
  const callOrigin =
    !context.ability?.fromHandOnly && player.drop.some((c) => c.instanceId === card.instanceId) ? "drop" : "hand";
  // ゲート・オブ・ドラゴン(preventCallFromZone)はドロップからの自己コールにも及ぶ（callSelected と同基準）。
  if (callOrigin === "drop" && isCallFromZoneRestricted(context.owner, card, "drop")) {
    addLog(`効果により、ドロップゾーンから${card.name}をコールできません。`);
    return { ok: false, reason: "call_from_zone_restricted" };
  }
  const cost = card.costs?.call || [];
  const adjustedSelfCallCost = adjustedCostSteps(player, card, "call", cost);
  if (adjustedSelfCallCost.length && !canPayStructuredCost(player, adjustedSelfCallCost, { sourceCard: card }).ok) {
    addLog(`${card.name}のコールコストを支払えません。`);
    return { ok: false, reason: "cannot_pay_call_cost" };
  }
  if (adjustedSelfCallCost.length) {
    // 【コールコスト】は通常コールと同じ対話式で払う（「場のモンスター1枚以上好きな枚数をソウルに入れる」等の
    // 枚数・対象を選べる。満月丸 X-CBT01/0013）。カードを元の場所から抜く前に払う＝不成立なら何も動かさず中断。
    const payment = await payStructuredCostWithSelection(player, adjustedSelfCallCost, { sourceCard: card, selectedCard: card });
    if (!payment.ok) {
      addLog(payment.reason || `${card.name}のコールコストを支払えません。`);
      return { ok: false, reason: "call_cost_unpaid" };
    }
  }
  const removeSelf = (pile) => {
    const index = pile.findIndex((c) => c.instanceId === card.instanceId);
    if (index >= 0) {
      pile.splice(index, 1);
      return true;
    }
    return false;
  };
  const fromDrop = removeSelf(player.drop);
  if (!fromDrop && !removeSelf(player.hand)) {
    addLog(`${card.name}はコールできる場所にありません。`);
    return { ok: false, reason: "self_not_found" };
  }
  card.enteredFromZone = callOrigin; // 発生元ゾーン記録（enteredFromZoneIn 用。前回登場元の残留も上書きで防ぐ）
  if (player.field[zone]) {
    dropFieldCardByRule(player, zone);
  }
  resetEnteringFieldCardState(card); // 前回場に居た時の一時状態を持ち込まない（第13回メカレビュー）
  player.field[zone] = card;
  recordImpactMonsterCall(context.owner, card, { byEffect: true });
  recordCardCalledThisTurn(context.owner, card); // 同名1ターンN枚上限の計上（第13回メカレビュー: 残り経路）
  card.conditionalSize = null; // 再コール時は前回のサイズ上書き(アンノウン0029等)をリセット
  applyScriptGrantedKeywords(card, step.grantKeywords || []);
  await enforceSizeLimit(player, zone);
  addLog(`${card.name}を${zoneLabel(zone)}にコールしました。`);
  if (step.resolveOnEnter !== false) {
    await resolveOnEnter(card, player, null, { byEffect: true, enterCauseCard: context.card });
  }
  return true;
}

// Z5(S-UB-C03/0058): 「このカードがキャラのソウルにあるなら、ソウルにあるこのカードをコールする」。
// 発見経路: findUsableSoulAbilities（13-abilities-core.js）が既存の soulAbilities 走査で無改修対応
// （このopを持つ能力自体を soulAbilities に定義する。既存カードはsoulAbilitiesを持たないため後方互換）。
// このカード自身がどこかの場カードのソウルに入っている前提で、そのソウルから取り出して場へコールする。
// 0058 のテキストにコールコストの記載が無いためコストは支払わない（callSelfFromHandForScriptとの違い）。
async function callSelfFromSoulForScript(step, context) {
  const card = context.card;
  if (!card) {
    return { ok: false, reason: "self_missing" };
  }
  let host = null;
  for (let owner = 0; owner < state.players.length && !host; owner += 1) {
    for (const zone of zones) {
      const fc = state.players[owner].field[zone];
      if (fc?.soul?.some((s) => s.instanceId === card.instanceId)) {
        host = fc;
        break;
      }
    }
  }
  if (!host) {
    addLog(`${card.name}はソウルにありません。`);
    return step.require === false ? true : { ok: false, reason: "not_in_soul" };
  }
  const player = state.players[context.owner];
  const zone = context.vars?.[step.zoneVar] || step.zone;
  if (!fieldZones.includes(zone)) {
    addLog(`${card.name}のコール先を選んでください。`);
    return { ok: false, reason: "missing_call_zone" };
  }
  // 必殺モンスターの共通ゲート（ソウルからの自己コールも制限に服する）。
  if (!impactMonsterCallAllowed(context.owner, card, { byEffect: true, specialCall: Boolean(step.specialCall) })) {
    addLog(`${card.name}は必殺モンスターのため、今はコールできません（1ターンに1枚・自分のファイナルフェイズのみ）。`);
    return { ok: false, reason: "impact_monster_call_restricted" };
  }
  if (turnCallRestrictionBlocks(context.owner, card)) {
    addLog(`${card.name}はこのターン、コール制限によりコールできません。`);
    return { ok: false, reason: "turn_call_restricted" };
  }
  const soulIndex = host.soul.findIndex((s) => s.instanceId === card.instanceId);
  const [removed] = host.soul.splice(soulIndex, 1);
  if (player.field[zone]) {
    dropFieldCardByRule(player, zone);
  }
  removed.conditionalSize = null; // 再コール時は前回のサイズ上書きをリセット
  resetEnteringFieldCardState(removed); // 前回場に居た時の一時状態を持ち込まない（第13回メカレビュー）
  player.field[zone] = removed;
  recordImpactMonsterCall(context.owner, removed, { byEffect: true });
  recordCardCalledThisTurn(context.owner, removed); // 同名1ターンN枚上限の計上（第13回メカレビュー: 残り経路）
  // ソウル発コールの登場元スタンプ。以前は未代入で、直前の登場元(例 "drop")が残り
  // 『ドロップから登場した時』が誤発火していた（第13回メカレビュー #8）。
  removed.enteredFromZone = "soul";
  applyScriptGrantedKeywords(removed, step.grantKeywords || []);
  await enforceSizeLimit(player, zone);
  addLog(`${removed.name}をソウルから${zoneLabel(zone)}にコールしました。`);
  if (step.resolveOnEnter !== false) {
    await resolveOnEnter(removed, player, null, { byEffect: true, enterCauseCard: context.card });
  }
  return true;
}

// Z8(S-UB-C03/0078): 選択2枚(var、同一オーナー・場ゾーン在)のフィールドゾーンを入れ替える。
// レスト状態・ソウル・ターン修正はカードオブジェクトに載っているため自動追従。継続効果はクエリ時計算
// （05-stats.js）のため再評価不要。pendingAttackの対象/攻撃者ゾーンも安全のため追従書き換えする。
function swapFieldPositionsForScript(step, context) {
  const selected = scriptSelection(step, context);
  const entryA = selected[0];
  const entryB = selected[1];
  if (!entryA?.card || !entryB?.card || entryA.owner !== entryB.owner) {
    addLog(`${context.card?.name || "効果"}で入れ替えるカードを選んでください。`);
    return step.require === false ? true : { ok: false, reason: "invalid_swap_selection" };
  }
  const owner = entryA.owner;
  const player = state.players[owner];
  const zoneA = entryA.zone;
  const zoneB = entryB.zone;
  if (!zoneA || !zoneB || zoneA === zoneB) {
    return step.require === false ? true : { ok: false, reason: "invalid_swap_zones" };
  }
  const cardA = player.field[zoneA];
  const cardB = player.field[zoneB];
  player.field[zoneA] = cardB;
  player.field[zoneB] = cardA;
  const pending = state.pendingAttack;
  if (pending) {
    if (pending.targetOwner === owner) {
      if (pending.targetZone === zoneA) pending.targetZone = zoneB;
      else if (pending.targetZone === zoneB) pending.targetZone = zoneA;
    }
    (pending.attackers || []).forEach((attacker) => {
      if (attacker.owner !== owner) return;
      if (attacker.zone === zoneA) attacker.zone = zoneB;
      else if (attacker.zone === zoneB) attacker.zone = zoneA;
    });
    if (pending.attackerOwner === owner) {
      if (pending.attackerZone === zoneA) pending.attackerZone = zoneB;
      else if (pending.attackerZone === zoneB) pending.attackerZone = zoneA;
    }
    // E2: 入れ替えで攻撃対象は同じカードのままエリアだけ変わる＝控えを付け替える（控えが現エリアと一致していた場合のみ）。
    const ref = pending.targetRef;
    if (ref && ref.owner === owner && (ref.zone === zoneA || ref.zone === zoneB)) {
      ref.zone = ref.zone === zoneA ? zoneB : zoneA;
    }
  }
  addLog(`${context.card?.name || "効果"}の効果で${zoneLabel(zoneA)}と${zoneLabel(zoneB)}のカードを入れ替えました。`);
  return true;
}

// Z13(S-UB-C03/0066《あの子》): デッキ最上位1枚を見ずに取り、裏向きモンスターとして空きエリアに出す。
// callSelectedAsMonsterForScript（既存・トークン専用）の配置本体を、デッキトップ直取り版に流用する。
// selectCards(from:"deck")は全デッキが見える仕様のため使用禁止（このopがデッキトップ直取りを担う）。
async function callTopDeckAsMonsterForScript(step, context) {
  const player = context.player || state.players[context.owner];
  const card = player.deck.pop();
  if (!card) {
    addLog(`${context.card?.name || "効果"}の効果を使いましたが、デッキがありません。`);
    declareDeckLoss(player);
    return step.require === false ? true : { ok: false, reason: "deck_empty" };
  }
  const allowedZones = Array.isArray(step.zones) ? step.zones : fieldZones;
  const emptyZones = allowedZones.filter((zone) => fieldZones.includes(zone) && !player.field[zone]);
  if (emptyZones.length === 0) {
    player.deck.push(card); // 置き場が無ければデッキに戻す（本来は空きエリアがある前提の効果）
    addLog(`${context.card?.name || "効果"}の効果を使いましたが、置くエリアがありません。`);
    return true;
  }
  let zone = emptyZones[0];
  if (emptyZones.length > 1) {
    const selectedZone = await chooseCardEntries(
      emptyZones.map((candidateZone) => ({
        card: { name: step.name || "裏向きのカード", rules: [], attributes: [], keywords: [], costs: {} },
        zone: candidateZone,
        note: zoneLabel(candidateZone),
      })),
      {
        title: `${context.card?.name || "効果"}のコール先`,
        lead: "コールするエリアを選んでください。",
        min: 1,
        allowCancel: false, // T2: 解決途中の必須選択は強制（キャンセル不可）
        max: 1,
        forceDialog: true,
        promptSeat: context.owner,
        purpose: "move",
      },
    );
    zone = selectedZone?.[0]?.zone || zone;
  }
  // r3 L4: 以下は実カード(card)の印字値を裏向きトークン表示用に恒久上書きする。上書き前に
  // printedFaceDownBackup へ退避しておき、場を離れる時に restoreFaceDownMonsterPrint で復元する
  // （復元しないと、離場後もドロップ/手札で「あの子」のまま名前/rules/属性/ステータスが残ってしまう）。
  // 裏向きトークンは「与えた特性だけを持つ素のトークン」＝キーワード/能力/継続/反撃も抑制する
  // （ver2.05: 裏向きは名前/能力を持たない一般則。第10回メカレビュー是正。復元用に退避してから空化する）。
  applyFaceDownMonsterToken(card, {
    name: step.name || card.name,
    size: step.size ?? 0,
    power: step.power ?? 0,
    critical: step.critical ?? 0,
    defense: step.defense ?? 0,
    attributes: step.attributes || [],
  });
  player.field[zone] = card;
  await enforceSizeLimit(player, zone);
  if (player.deck.length === 0) {
    declareDeckLoss(player);
  }
  addLog(`${context.card?.name || "効果"}の効果でデッキの上から1枚を裏向きで${zoneLabel(zone)}に置きました。`);
  return true;
}

// r3 L4(S-UB-C03/0066《あの子》): callTopDeckAsMonsterForScriptが実カードへ恒久上書きした
// 裏向きトークン用の表示値(name/rules/attributes/additionalNames/size/power/critical/defense)を、
// このカードが場を離れる際に printedFaceDownBackup から復元する。faceDownMonster でないカードや
// バックアップが無いカード（callSelectedAsMonsterForScript由来の既存トークン等）には何もしない。
// 呼び出し元: resetLeftFieldCardState（手札/デッキへの帰還系）、destroyFieldCard・dropFieldCardByRule
// （破壊/ドロップ系）、detachFieldCardForMove（scriptによる場外移動系）。
// 裏向きモンスタートークン化の共通処理: 実カードの印字値(名前/rules/属性/別名/ステータス)に加えて
// キーワード/能力/継続/反撃も printedFaceDownBackup へ退避し、与えた特性だけの「素のトークン」へ上書きする。
// 場を離れる時に restoreFaceDownMonsterPrint で実カードへ復元する。callTopDeckAsMonster(《あの子》)と
// callSelectedAsMonster(晴明/ビリ・キナータ)が共有する（第10回メカレビュー: 能力/キーワード漏れ・離場後残留の是正）。
function applyFaceDownMonsterToken(card, token) {
  card.printedFaceDownBackup = {
    name: card.name,
    rules: card.rules,
    attributes: card.attributes,
    additionalNames: card.additionalNames,
    printedAdditionalNames: card.printedAdditionalNames,
    size: card.size,
    power: card.power,
    critical: card.critical,
    defense: card.defense,
    keywords: card.keywords,
    abilities: card.abilities,
    continuous: card.continuous,
    counterattack: card.counterattack,
  };
  card.currentType = "monster";
  card.faceDownMonster = true;
  card.name = token.name;
  card.rules = [];
  card.additionalNames = [];
  card.printedAdditionalNames = [];
  card.size = token.size ?? 0;
  card.power = token.power ?? 0;
  card.critical = token.critical ?? 0;
  card.defense = token.defense ?? 0;
  card.attributes = token.attributes || [];
  card.keywords = [];
  card.abilities = [];
  card.continuous = [];
  card.counterattack = false;
  card.conditionalSize = null;
}

function restoreFaceDownMonsterPrint(card) {
  if (!card?.faceDownMonster || !card.printedFaceDownBackup) {
    return;
  }
  const backup = card.printedFaceDownBackup;
  card.name = backup.name;
  card.rules = backup.rules;
  card.attributes = backup.attributes;
  card.additionalNames = backup.additionalNames;
  card.printedAdditionalNames = backup.printedAdditionalNames;
  card.size = backup.size;
  card.power = backup.power;
  card.critical = backup.critical;
  card.defense = backup.defense;
  // 第10回メカレビュー: キーワード/能力/継続/反撃も復元する（トークン化時に素化した分を実カードへ戻す）。
  card.keywords = backup.keywords;
  card.abilities = backup.abilities;
  card.continuous = backup.continuous;
  card.counterattack = backup.counterattack;
  card.faceDownMonster = false;
  delete card.printedFaceDownBackup;
}

async function callSelectedAsMonsterForScript(step, context) {
  const entry = scriptSelection(step, context)[0];
  const zone = context.vars[step.zoneVar] || step.zone;
  if (!entry?.card || !fieldZones.includes(zone)) {
    addLog(`${context.card.name}で置くカードとエリアを選んでください。`);
    return { ok: false, reason: "missing_monster_card_or_zone" };
  }
  const player = state.players[entry.owner ?? context.owner];
  const moved = takeScriptSelectionCards([entry]);
  const calledCard = moved[0]?.card;
  if (!calledCard) {
    return { ok: false, reason: "monster_card_missing" };
  }
  if (player.field[zone]) {
    dropFieldCardByRule(player, zone);
  }
  // 晴明/ビリ・キナータは名前を与えない匿名の裏向きトークン＝『（裏向き）』表記(viewFor と同じ)。callTopDeck と同形に
  // 印字値/キーワード/能力/継続/反撃を退避＋素化する。これで①面前中に下敷きの能力が漏れず、②離場時
  // restoreFaceDownMonsterPrint が発火し実カードへ復帰する（第10回メカレビュー: backup未作成による残留を是正）。
  applyFaceDownMonsterToken(calledCard, {
    name: "（裏向き）",
    size: step.size ?? 0,
    power: step.power ?? 0,
    critical: step.critical ?? 0,
    defense: step.defense ?? 0,
    attributes: step.attributes || [],
  });
  player.field[zone] = calledCard;
  await enforceSizeLimit(player, zone);
  // pt-fix-c T7-8: 出所は選択元（ビリ・キナータ＝相手のドロップ）。以前は「手札のカード」固定だった。
  const sourceLabel = scriptSourceLabel(entry.source || step.from || "hand") || "手札";
  const whose = (entry.owner ?? context.owner) === context.owner ? "" : "相手の";
  addLog(`${context.card.name}の効果で${whose}${sourceLabel}のカードを${whose}${zoneLabel(zone)}に裏向きのモンスターとして置きました。`);
  return true;
}

async function callSelectedToEmptyZonesForScript(step, context) {
  if (step.simultaneous) {
    return callSelectedSimultaneouslyForScript(step, context);
  }
  const selected = scriptSelection(step, context);
  if (selected.length === 0) {
    return step.require === false ? true : { ok: false, reason: "missing_call_cards" };
  }
  const player = context.player;
  // step.zones でコール先を限定できる（0010「レフトかライトにコール」）。既定は全フィールドゾーン。
  const allowedZones = Array.isArray(step.zones) ? step.zones : fieldZones;
  const calledZones = []; // pt-fix-d: このステップでコールしたエリア（上書きコールで自分の直前のコールを潰さない）
  for (const entry of selected) {
    // 必殺モンスターの共通ゲート: 効果によるコールも「1ターンに1枚・自分のファイナルフェイズのみ」に服する。
    if (!impactMonsterCallAllowed(entry.owner ?? context.owner, entry.card, { byEffect: true, specialCall: Boolean(step.specialCall) })) {
      addLog(`${entry.card.name}は必殺モンスターのため、今はコールできません（1ターンに1枚・自分のファイナルフェイズのみ）。`);
      continue;
    }
    if (turnCallRestrictionBlocks(entry.owner ?? context.owner, entry.card)) {
      addLog(`${entry.card.name}はこのターン、コール制限によりコールできません。`);
      continue;
    }
    // 同名1ターンN枚上限(callLimitPerTurn)は効果コールも合算する（第11回メカレビュー）。
    if (isCallCountLimitedThisTurn(entry.owner ?? context.owner, entry.card)) {
      addLog(`${entry.card.name}はこのターン、これ以上コールできません。`);
      continue;
    }
    // ゲート・オブ・ドラゴン(preventCallFromZone)はこの経路のドロップ発コールにも及ぶ（callSelected と同基準）。
    if ((entry.source || step.from) === "drop" && isCallFromZoneRestricted(entry.owner ?? context.owner, entry.card, "drop")) {
      addLog(`効果により、ドロップゾーンから${entry.card.name}をコールできません。`);
      continue;
    }
    // コール先ゾーン制限(センター禁止/cannotCallZones/callZones)に服す＝禁止ゾーンは候補から除外（第11回メカレビュー）。
    const callableZones = allowedZones.filter(
      (zone) => fieldZones.includes(zone) && !isCallZoneBlocked(entry.owner ?? context.owner, entry.card, zone),
    );
    let emptyZones = callableZones.filter((zone) => !player.field[zone]);
    // step.overwriteWhenFull: 空きが無ければ使用中のエリアにもコールできる（元のモンスターはルール処理でドロップへ。
    // ver2.05 コールの流れ Q3・lookTopSelectToCall と同方式）。未指定は従来どおり空きエリアのみ。
    let overwriting = false;
    if (emptyZones.length === 0 && step.overwriteWhenFull) {
      // pt-fix-d: 発生源のエリア（excludeSourceZone）とこのステップで先にコールしたエリアは上書き先にしない。
      emptyZones = filterOverwriteCallZones(callableZones, step, context, entry.owner ?? context.owner, calledZones);
      overwriting = true;
    }
    if (emptyZones.length === 0) {
      continue;
    }
    let zone = emptyZones[0];
    // pt-fix-d: 上書きコールのエリアは自動で決めない（どのモンスターをドロップに置くかはプレイヤーが選ぶ）。
    if ((step.chooseZones || overwriting) && emptyZones.length > 1) {
      const selectedZone = await chooseCardEntries(
        emptyZones.map((candidateZone) => ({
          card: entry.card,
          owner: entry.owner ?? context.owner,
          zone: candidateZone,
          note: zoneLabel(candidateZone),
        })),
        {
          title: `${entry.card.name}のコール先`,
          lead: "コールするエリアを選んでください。",
          min: 1,
          allowCancel: false, // T2: 解決途中の必須選択は強制（キャンセル不可）
          max: 1,
          forceDialog: true,
          promptSeat: context.owner, // 能力主体の席へ（CPU対戦/権威サーバの誤配送防止）
          purpose: "move",
        },
      );
      zone = selectedZone?.[0]?.zone;
    }
    if (!zone) {
      continue;
    }
    if (step.payCost) {
      const payment = await payCardCostWithSelection(player, entry.card, step.payCost, entry.card, {
        sourceCard: entry.card,
        callFromZone: entry.source, // E-XU3: コール元ゾーン（drop/soul/deck 等）を軽減判定へ橋渡し
      });
      if (!payment.ok) {
        addLog(payment.reason);
        continue;
      }
    }
    const movedEntries = takeScriptSelectionCards([entry]);
    const calledCard = movedEntries[0]?.card;
    if (!calledCard) {
      continue;
    }
    if (player.field[zone]) {
      dropFieldCardByRule(player, zone); // overwriteWhenFull の上書きコール（空きエリアのみの既定では起きない）
    }
    resetEnteringFieldCardState(calledCard); // 前回場に居た時の一時状態を持ち込まない（第13回メカレビュー）
    player.field[zone] = calledCard;
    calledZones.push(zone);
    // 発生元ゾーン記録（enteredFromZoneIn 用＝『ドロップからコールされた/登場した時』誘発。飛雲丸0056/デアデビル等）。
    // callSelectedForScript(:2752)と同じスタンプ。この空きエリアコール経路だけ刻み忘れており、ドロップからの
    // 登場時誘発が全て不発になっていた（コール経路の違いで登場時誘発の可否が変わるのは仕様外）。
    calledCard.enteredFromZone = entry.source || step.from || null;
    recordImpactMonsterCall(entry.owner ?? context.owner, calledCard, { byEffect: true });
    recordCardCalledThisTurn(entry.owner ?? context.owner, calledCard); // 同名1ターンN枚上限の計上（第11回メカレビュー）
    // G5(D-EB01/0023): 「そのカードは場から離れるまでサイズ0になり、ファイナル攻撃可」。
    // enforceSizeLimit より前に conditionalSize を付与しないと元サイズでサイズ超過と誤判定される。
    // 未指定時は従来通り null リセット（再コール時に古いサイズ上書きを引きずらない。アンノウン0029等）。
    calledCard.conditionalSize = step.grantConditionalSize
      ? {
          size: step.grantConditionalSize.size ?? 0,
          granterInstanceId: context.card?.instanceId,
          granterName: context.card?.name, // 名前基準の在場判定（同名2枚目でも継続）
          unconditional: Boolean(step.grantConditionalSize.unconditional),
        }
      : null;
    if (step.grantFinalPhaseAttack) {
      calledCard.grantedFinalPhaseAttack = true;
    }
    applyScriptGrantedKeywords(calledCard, step.grantKeywords || []);
    await enforceSizeLimit(player, zone);
    addLog(`${context.card.name}の効果で${calledCard.name}を${zoneLabel(zone)}にコールしました。`);
    // 登場時誘発は既定で放送する（callSelectedForScript と同基準・第13回メカレビューで opt-in → opt-out へ統一）。
    if (step.resolveOnEnter !== false) {
      await resolveOnEnter(calledCard, player, null, { byEffect: true, enterCauseCard: context.card });
    }
  }
  return true;
}

// rulings-f（真・迅雷フォーメーション BT03/0028・Q1148/Q851）: 選んだカードを「同時に」コールする。
// - コール先は全カード分を先に決める。使用中のエリア・このコールで先に選んだエリアも選べる（Q851: 重なったら
//   ★ルール処理★＝そのエリアの最後に置かれたもの以外をドロップ。同時に置いたもの同士は持ち主が残す1枚を選ぶ）。
// - 【コールコスト】はまとめて払う（Q1148）。支払いの間、コールするカードは移動元から取り出して保持する＝
//   同時にコールする他のカードをコストに使えない（場にもドロップにも無い）。払えなかったカードは移動元へ戻す。
// - 全カードを置いてから、重なり・サイズ超過の★ルール処理★（今回置いたカードは「最後に置かれた」側）→登場時誘発。
// 既存の逐次版（simultaneous 未指定）は無改変。
async function callSelectedSimultaneouslyForScript(step, context) {
  const selected = scriptSelection(step, context);
  if (selected.length === 0) {
    return step.require === false ? true : { ok: false, reason: "missing_call_cards" };
  }
  const player = context.player;
  const allowedZones = Array.isArray(step.zones) ? step.zones : fieldZones;
  const plans = [];
  for (const entry of selected) {
    const seat = entry.owner ?? context.owner;
    if (!impactMonsterCallAllowed(seat, entry.card, { byEffect: true, specialCall: Boolean(step.specialCall) })) {
      addLog(`${entry.card.name}は必殺モンスターのため、今はコールできません（1ターンに1枚・自分のファイナルフェイズのみ）。`);
      continue;
    }
    if (turnCallRestrictionBlocks(seat, entry.card)) {
      addLog(`${entry.card.name}はこのターン、コール制限によりコールできません。`);
      continue;
    }
    if (isCallCountLimitedThisTurn(seat, entry.card)) {
      addLog(`${entry.card.name}はこのターン、これ以上コールできません。`);
      continue;
    }
    if ((entry.source || step.from) === "drop" && isCallFromZoneRestricted(seat, entry.card, "drop")) {
      addLog(`効果により、ドロップゾーンから${entry.card.name}をコールできません。`);
      continue;
    }
    const callableZones = allowedZones.filter((zone) => fieldZones.includes(zone) && !isCallZoneBlocked(seat, entry.card, zone));
    if (callableZones.length === 0) {
      continue;
    }
    const claimed = new Set(plans.map((plan) => plan.zone));
    const isBusy = (zone) => Boolean(player.field[zone]) || claimed.has(zone);
    // 空いているエリアを先に並べる（使用中/このコールで選択済みのエリアは後ろ。CPU は occupied の無い方を選ぶ）。
    const ordered = [...callableZones.filter((zone) => !isBusy(zone)), ...callableZones.filter(isBusy)];
    let zone = ordered[0];
    if (step.chooseZones && ordered.length > 1) {
      const picked = await chooseCardEntries(
        ordered.map((candidateZone) => ({
          card: entry.card,
          owner: seat,
          zone: candidateZone,
          occupied: isBusy(candidateZone),
          note: isBusy(candidateZone) ? `${zoneLabel(candidateZone)}（使用中：重なるとルール処理でドロップ）` : zoneLabel(candidateZone),
        })),
        {
          title: `${entry.card.name}のコール先`,
          lead: "コールするエリアを選んでください（同時にコールします）。",
          min: 1,
          allowCancel: false, // T2: 解決途中の必須選択は強制（キャンセル不可）
          max: 1,
          forceDialog: true,
          promptSeat: context.owner,
          purpose: "move",
        },
      );
      zone = picked?.[0]?.zone;
    }
    if (!zone) {
      continue;
    }
    plans.push({ entry, zone });
  }
  if (plans.length === 0) {
    return true;
  }
  // 移動元から取り出して保持し、コストをまとめて払う。
  const taken = takeScriptSelectionCards(plans.map((plan) => plan.entry));
  const takenById = new Map(taken.map((moved) => [moved.card.instanceId, moved]));
  const paid = [];
  for (const plan of plans) {
    const moved = takenById.get(plan.entry.card.instanceId);
    if (!moved) {
      continue;
    }
    if (step.payCost) {
      const payment = await payCardCostWithSelection(player, moved.card, step.payCost, moved.card, {
        sourceCard: moved.card,
        callFromZone: plan.entry.source,
      });
      if (!payment.ok) {
        addLog(payment.reason);
        const pile = scriptPileForSource(moved.owner ?? context.owner, moved.source, { card: moved.sourceCard });
        (pile || player.drop).push(moved.card);
        continue;
      }
    }
    paid.push({ ...plan, card: moved.card });
  }
  if (paid.length === 0) {
    return true;
  }
  // 同じエリアへ同時に置くカードが複数なら、持ち主が残す1枚を選ぶ（他はルール処理でドロップ）。
  const byZone = new Map();
  for (const plan of paid) {
    if (!byZone.has(plan.zone)) byZone.set(plan.zone, []);
    byZone.get(plan.zone).push(plan);
  }
  const placed = [];
  for (const [zone, group] of byZone) {
    let keep = group[group.length - 1];
    if (group.length > 1) {
      const picked = await chooseCardEntries(
        group.map((plan) => ({ card: plan.card, owner: context.owner, zone })),
        {
          title: `${zoneLabel(zone)}に残すカード`,
          lead: "同じエリアに同時にコールしました。残す1枚を選んでください（他はルール処理でドロップに置きます）。",
          min: 1,
          max: 1,
          forceDialog: true,
          allowCancel: false,
          promptSeat: context.owner,
        },
      );
      keep = group.find((plan) => plan.card.instanceId === picked?.[0]?.card?.instanceId) || keep;
    }
    if (player.field[zone]) {
      const old = player.field[zone];
      dropFieldCardByRule(player, zone);
      addLog(`${zoneLabel(zone)}に重なったため、${old.name}をルール処理でドロップに置きました。`);
    }
    for (const plan of group) {
      const calledCard = plan.card;
      resetEnteringFieldCardState(calledCard);
      calledCard.enteredFromZone = plan.entry.source || step.from || null;
      recordImpactMonsterCall(context.owner, calledCard, { byEffect: true });
      recordCardCalledThisTurn(context.owner, calledCard);
      if (plan !== keep) {
        player.drop.push(calledCard);
        addLog(`${context.card.name}の効果で${calledCard.name}を${zoneLabel(zone)}にコールしましたが、重なったためルール処理でドロップに置きました。`);
        continue;
      }
      calledCard.conditionalSize = step.grantConditionalSize
        ? {
            size: step.grantConditionalSize.size ?? 0,
            granterInstanceId: context.card?.instanceId,
            granterName: context.card?.name,
            unconditional: Boolean(step.grantConditionalSize.unconditional),
          }
        : null;
      if (step.grantFinalPhaseAttack) {
        calledCard.grantedFinalPhaseAttack = true;
      }
      applyScriptGrantedKeywords(calledCard, step.grantKeywords || []);
      player.field[zone] = calledCard;
      placed.push({ card: calledCard, zone });
      addLog(`${context.card.name}の効果で${calledCard.name}を${zoneLabel(zone)}にコールしました。`);
    }
  }
  await enforceSizeLimit(player, placed.map((entry) => entry.zone));
  if (step.resolveOnEnter !== false) {
    for (const { card: calledCard } of placed) {
      if (findFieldCardSlot(calledCard)) {
        await resolveOnEnter(calledCard, player, null, { byEffect: true, enterCauseCard: context.card });
      }
    }
  }
  return true;
}

async function stackCallSelectedForScript(step, context) {
  const entry = scriptSelection(step, context)[0];
  // X16(D-BT01/0020): zoneVar 指定時は「事前に選択した場カード」のゾーンへ重ねる（既定は発生源の場所＝後方互換）。
  const zoneFromVar = step.zoneVar
    ? findFieldCardSlot(scriptSelection({ var: step.zoneVar }, context)[0]?.card)?.zone
    : null;
  const zone = zoneFromVar ?? context.zone ?? findFieldCardSlot(context.card)?.zone;
  if (!entry?.card || !fieldZones.includes(zone)) {
    addLog(`${context.card.name}で重ねてコールするカードを選んでください。`);
    return { ok: false, reason: "missing_stack_call_card" };
  }
  // 必殺モンスターの共通ゲート（byEffect: 効果による重ねコールは⑤により1ターン1枚・ファイナル限定に服さない）。
  // F1: 重ねコール判定なので stackCall:true を渡し、raiseImpactCallCap{stackOnly:true}（ジェムクローン）の cap 解放を算入する。
  if (!impactMonsterCallAllowed(entry.owner ?? context.owner, entry.card, { byEffect: true, stackCall: true, specialCall: Boolean(step.specialCall) })) {
    addLog(`${entry.card.name}は必殺モンスターのため、今はコールできません（1ターンに1枚・自分のファイナルフェイズのみ）。`);
    return { ok: false, reason: "impact_monster_call_restricted" };
  }
  if (turnCallRestrictionBlocks(entry.owner ?? context.owner, entry.card)) {
    addLog(`${entry.card.name}はこのターン、コール制限によりコールできません。`);
    return { ok: false, reason: "turn_call_restricted" };
  }
  // 同名1ターンN枚上限とコール先ゾーン制限(センター禁止/cannotCallZones/callZones)は効果の重ねコールも服す（第11回メカレビュー）。
  if (isCallCountLimitedThisTurn(entry.owner ?? context.owner, entry.card)) {
    addLog(`${entry.card.name}はこのターン、これ以上コールできません。`);
    return { ok: false, reason: "call_count_limited" };
  }
  if (isCallZoneBlocked(entry.owner ?? context.owner, entry.card, zone)) {
    addLog(`${entry.card.name}は${zoneLabel(zone)}にコールできません。`);
    return { ok: false, reason: "call_zone_blocked" };
  }
  const player = context.player;
  if (step.payCost) {
    // 選んだカードのコール等コストを支払ってから重ねる（H-EB04/0004: ドロップから重ねコール時のコスト）。
    // 支払い失敗時は選択したカードを動かさず、重ねコール自体を中止する。
    const payment = await payCardCostWithSelection(player, entry.card, step.payCost, entry.card, {
      sourceCard: entry.card,
      callFromZone: entry.source, // E-XU3: コール元ゾーン（drop/soul/deck 等）を軽減判定へ橋渡し
    });
    if (!payment.ok) {
      addLog(payment.reason);
      return { ok: false, reason: "stack_call_cost_unpaid" };
    }
  }
  const moved = takeScriptSelectionCards([entry]);
  const calledCard = moved[0]?.card;
  if (!calledCard) {
    addLog(`${context.card.name}で選んだカードが移動できません。`);
    return { ok: false, reason: "stack_call_card_missing" };
  }
  stackFieldCardAsSoul(player, zone, calledCard);
  // 発生元ゾーン記録（重ねコールも『ドロップからコールされた時』の対象。callSelectedForScript:2752 と同じスタンプ）。
  calledCard.enteredFromZone = entry.source || step.from || null;
  recordImpactMonsterCall(entry.owner ?? context.owner, calledCard, { byEffect: true });
  recordCardCalledThisTurn(entry.owner ?? context.owner, calledCard); // 同名1ターンN枚上限の計上（第11回メカレビュー）
  await enforceSizeLimit(player, zone);
  addLog(`${context.card.name}の効果で${calledCard.name}を${zoneLabel(zone)}に重ねてコールしました。`);
  // 登場時誘発は既定で放送する（callSelectedForScript と同基準・第13回メカレビューで opt-in → opt-out へ統一）。
  if (step.resolveOnEnter !== false) {
    await resolveOnEnter(calledCard, player, null, { byEffect: true, enterCauseCard: context.card });
  }
  return true;
}

function placeSelectedForScript(step, context) {
  const entry = scriptSelection(step, context)[0];
  if (!entry?.card) {
    addLog(`${context.card.name}で配置するカードを選んでください。`);
    return { ok: false, reason: "missing_place_card" };
  }
  const player = state.players[entry.owner ?? context.owner];
  const zone = resolveScriptPlaceZone(step, player);
  if (!zone) {
    addLog(step.noZoneMessage || "配置できる場所がありません。");
    return { ok: false, reason: "missing_place_zone" };
  }
  const moved = takeScriptSelectionCards([entry]);
  const placedCard = moved[0]?.card;
  if (!placedCard) {
    addLog(`${context.card.name}で選んだカードが移動できません。`);
    return { ok: false, reason: "place_card_missing" };
  }
  if (step.currentType) {
    placedCard.currentType = step.currentType;
  }
  player.field[zone] = placedCard;
  if (step.log) {
    addLog(step.log.replace("{cards}", placedCard.name).replace("{zone}", zoneLabel(zone)));
  } else {
    addLog(`${context.card.name}の効果で${placedCard.name}を${zoneLabel(zone)}に置きました。`);
  }
  return true;
}

function resolveScriptPlaceZone(step, player) {
  if (step.zone === "firstEmptySet") {
    return firstEmptySetZone(player); // rule-call-11: 設置の枚数に上限なし
  }
  if (step.zone === "firstEmptyField") {
    return fieldZones.find((zone) => !player.field[zone]);
  }
  return step.zone && !player.field[step.zone] ? step.zone : null;
}

function shuffleDeckForScript(step, context) {
  scriptOwnersForController(step.controller || "self", context.owner).forEach((owner) => {
    shuffleInPlace(state.players[owner].deck);
    if (step.log !== false) {
      addLog(`${state.players[owner].name}はデッキをシャッフルしました。`);
    }
  });
  return true;
}

function stopUnlessMovedToDropMatchesForScript(step, context) {
  const movedCards = context.movedToDrop || [];
  const matched = movedCards.some((card) => matchesCardFilter(card, step.filter || {}));
  if (matched) {
    return true;
  }
  if (step.message) {
    addLog(interpolateScriptMessage(step.message, context));
  }
  return { ok: false, reason: "moved_to_drop_condition_not_met" };
}

function interpolateScriptMessage(message, context) {
  return String(message)
    .replaceAll("{card}", context.card?.name || "")
    .replaceAll("{player}", context.player?.name || "")
    .replace(/\{selection:([^}]+)\}/g, (_match, varName) =>
      scriptSelection({ var: varName }, context)
        .map((entry) => entry.card?.name)
        .filter(Boolean)
        .join("、"),
    );
}

function isScriptEffectStep(step) {
  return [
    "relocateFieldMonstersToDistinctZones",
    "treatAsBuddyThisTurn",
    "scheduleZoneMoveAtTurnEnd",
    "draw",
    "searchDeckToHand", // X4(D-BT01)
    "restrictCallThisTurn", // X6(D-BT01/0064)
    "restrictCallCountPerTurn", // E-XB7(X-SS03/0060 ロイヤルティ): chooseBranch の option.script（3択の1つ）から呼べるよう許可
    "discardRandomFromHand", // E-XB8(X-CP03/0058 ファントム・ゲッター): script 経由でも使えるよう許可（effect版 src/15 に委譲）
    "returnTargetSoulToHand", // E-XB11(X-SS03/0057 アトラ"SD"): script 経由でも使えるよう許可（dropTargetSoul と同格）
    "lookTopSelectToSoulRestToDrop", // X10(D-BT01/0044)
    "lookTopSelectToCall", // E-XB39(X-BT04/0027/0053/0081 モンスターエッグ群): 非破壊look→コール→残りデッキ戻し（effect版 src/15 へ委譲）
    "lookTopDistribute", // E-XB40(X-BT04/0008 天晶の祝福): 動的count(countFrom)の非破壊look→ゲージ/手札/デッキ下の3方向振り分け（effect版 src/15 へ委譲）
    "setConditionalSizeScope", // X11b(D-BT01/0131)
    "addTurnContinuous", // X19(D-BT01/0131)
    "grantPhaseCallRight", // X-CBT01/0008 サツキG 逆天: フェイズ中のソウル無償コール権（effect版 src/15 へ委譲）
    "stackOnFlag", // E-XB67(X2-BT01/0003 ダ・エーワ後段): 「手札/デッキ横断で1枚選び→フラッグの上に重ね→ライフ+5」を
    //   両立させるための script 許可。効果版 src/15-ability-effects.js:1461 stackOnFlag（stackPlayerFlag で player.flag を
    //   flagId 定義へ差し替え）へ委譲する。選択(selectCards)→重ね(stackOnFlag)→ライフ(gainLife)の script を1本で組める。
    //   flagId 未指定/差し替え不能なら stackPlayerFlag が false を返しログのみ（script は停止しない＝後方互換）。
    "putTopDeckToGauge",
    "putTopDeckToGaugeIfBuddyOnField",
    "moveTopDeckToDrop",
    "gainLife",
    "dealDamage",
    "dealDamageByFieldCardStat",
    "discardAllHand",
    "discardHand",
    "moveHandToGauge",
    "moveMatchingDropToHand",
    "moveGaugeToDrop",
    "revealHand",
    "setNextActivatedCostMayUseOpponentGauge",
    "eachPlayerTopDeckToDropThenDamageOrLife",
    "rockPaperScissorsDamageLosers",
    "rockPaperScissorsBranch", // E-XB74①(X2-SP/0013): 単発ジャンケン→結果分岐（効果版 src/15 へ委譲）。script でも組めるよう許可
    "topTwoRevealOneOpponentRandomToHandOrGauge",
    "startAttackPhase",
    // 第6回レビュー(H-BT04/0046 レディアント・ストリーム！): 『君の場のモンスター1枚と《武器》を【スタンド】し、
    // もう1度アタックフェイズを行う。そのアタックフェイズ中、相手は【対抗】を使えない』。standAll(武器スタンド)と
    // preventOpponentCounterThisTurn が許可リストに無く、script が unknown_script_op:standAll で中断→2度目の
    // アタックフェイズ/対抗不可がまるごと不発だった。両 op は effect版(src/15:standAll/preventOpponentCounterThisTurn)へ
    // 委譲されるだけの state 純粋 op。startAttackPhase と同格で許可する。
    "standAll",
    "preventOpponentCounterThisTurn",
    "restSelf",
    // standTarget を script からも使えるよう許可（effect版 src/15 の standTarget へ委譲。target:"$self" は
    // resolveEffectReference が発生源へ解決）。ifCondition(lastDestroySucceeded) の then で自壊スタンドする
    // インフェルノ/ディミオスソード・ドラゴン/ミセリア等は、この許可が無いと「未実装のscript命令」で script が
    // 停止し報酬（スタンド＋後続破壊）が不発だった（F1 と同経路で露見した欠落・後方互換＝旧挙動は常に停止）。
    "standTarget",
    "setLife", // E-XB56①(X-UB03/0001 ギアゴッド ver.1ØØØØ): 「ライフが3以下なら10にする」を無償複数コール(script専用op)と同一 ability で両立させるため script 許可op に加える（effect版 src/15:662 へ委譲）。ifCondition(script) の then に置いて条件付き代入する。未指定の既存カードは script から未使用＝挙動不変。
    "setLifeZeroSafeguard",
    "banEffectDrawTemporal", // E-PR14(PR/0380): script からも使えるよう許可（effect版 src/15 に委譲）
    "preventAllDamageThisTurn",
    "dropSelf",
    "destroySelf",
    "destroy",
    "destroyAll",
    "moveTargetToDrop",
    "putTopDeckToSoul",
    "moveSourceSoulToHand",
    "returnToHand",
    "returnSelfToHand",
    "returnAllToHand",
    "modifyStats",
    "modifyStatsAll",
    "modifyStatsBySelectedCard",
    "modifyStatsByFieldCardStat",
    "modifyStatsIfTargetAttribute",
    "grantKeyword",
    "dropTargetSoul",
    "nullifyAttack",
    "nullifyPendingAction",
    "redirectPendingAttackToSelf",
    "putTopDeckToGaugeEqualToLastDamage",
    "destroyOpponentMonsterWithPowerLteOwnWeapon",
    "moveTargetToZone",
    "moveTargetToEmptyZone",
    "moveSelfToTargetSoul",
    "dropEventCard",
    "preventOwnMonsterAttacksThisTurn",
    "scheduleOpponentTurnSkip", // E-XB28(X-BT03/0102 逆天③): script 経由でも使えるよう許可（effect版 src/15 に委譲）
    "scheduleLossAtNextOwnTurnEnd", // E-XB32(X-BT04/0002 ドラゴウーノ): 予約敗北（effect版 src/15 へ委譲）
    "resetBoardToDeckAndRefill", // E-XB36(X-BT04/0103 ミセリア 逆天): 盤面リセット複合op（effect版 src/15 へ委譲）
    "cancelRecentLifeLink",
    "cancelLifeLink",
    "cancelCallOpportunityLifeLink",
    "reduceNextDamage",
    "preventNextDamage",
    "setPreventNextDestroy",
    "setDelayedDestroyAtOpponentTurnEnd",
    "setDelayedDestroyAtTurnEnd",
    "setDelayedDestroy",
    "shuffleDropIntoDeck",
    "takeExtraTurnAfterThis",
    "gainLifeMinusMatchingDropCount",
    "winGame",
    "lookTopSelectToHandRestToBottom",
    "lookTopSelectToSoulOrHand", // E-ZA3(X-SS02/0001 英雄竜 ジャックナイフ): デッキ上1枚look→ソウル/手札の二択
    "revealTopDamagePerMatchRestToBottom",
    "revealTopCard", // E-XC1(X-CP02 コスモドラグーン reveal-gate): デッキ上1枚を両席公開＝context.revealedCard 記録
    "putRevealedToDeckBottom", // E-XC1: 公開カードをデッキ下へ（不一致 else 分岐 / 「その後デッキの下」型）
    // Z2/Z4(e)/Z4(f)/Z6/Z9/Z12(b)/Z14(g)（S-UB-C03）: script(ability.script)からも使えるよう許可リストに追加。
    "putTopDeckToBuddyZoneFaceDown",
    "moveSelfToBuddyZoneFaceDown",
    "redirectPendingAttackToSelected",
    "grantTurnProtection",
    "grantTurnDamageReduction",
    "grantTurnDestroyImmunity",
    "preventLossUntilOpponentTurnStart", // E-XB1(X-BT02/0113 アステリズム・エフェクト): chooseBranch から敗北保護を付与（effect版 src/15 へ委譲）
    "setPreventNextLeaveField",
    "preventStandThisTurn",
    "preventStandNextTurn", // E-XC10(X-CP02/0070 グラビトン・ジェネレーター): 次の相手スタートフェイズ 全体スタンド不可
    "returnSelfToDeckBottom", // E-XC11(X-CP02/0016 ネクタル): 場のこのカードをデッキの下へ（effect版 src/15 へ委譲）
    "nullifySelectedAbilities", // E-XC8(X-CP02/0040 マインドフェイカー): 選択1枚をそのターン中 能力無効化
    // E-XB49②(X-CBT01/0008 逆天戦艦 サツキG 逆天後段): 「君の場のモンスター全ての能力を無効化し、〜無償コールできる」を
    // 1つの ability(script) で両立させるため script 許可op に加える（effect版 src/15:1529 へ委譲）。script なら
    // nullifyFieldAbilities（自身も無効化）→ 続くソウル無償コールstep を同一 script の連続実行で処理でき、
    // findUsableFieldAbilities のカード単位 nullify ゲート（別ability だと後段が発見不能になる問題）を回避できる
    //（実行中の script は再発見を経ないため自己無効化に阻まれない）。既存カードは script から未使用＝挙動不変。
    "nullifyFieldAbilities",
    "dropSoulSourceCard", // E-XC13(X-CP02/0046 ビガーブレイブ): triggered soulAbility から発生源ソウル札をドロップへ
    "revealRandomHandThenBranch", // E-XU1(X-UB01/0057 パル子): 相手手札ランダム1枚公開＋種別分岐（effect版 src/15 へ委譲）
    "skipToFinalPhase", // E-XV2(X-UB02/0036): メイン→ファイナルへスキップ（effect版 src/15 へ委譲。script からも使用可）
    "endFinalPhase",
    "endCurrentTurn", // E-XB42(X-BT04/0099 逆天殺 後段): 現在ターン即終了（effect版 src/15 へ委譲。script 断片からも使用可）
    "gainTemporaryWorldFromVar", // E-PR15(PR/0461): 選択カードのワールドを発生源へそのターン中付与（card.turnWorlds）
    "grantTemporaryDestroyImmunitySelected", // E-PR17(PR/0478): 選択カードへそのターン中の破壊耐性を付与（grantedTempDestroyImmunities）
  ].includes(step.op);
}

function applyScriptGrantedKeywords(card, keywords) {
  keywords.forEach((keyword) => {
    if (keyword === "counterattack") {
      card.counterattack = true;
      return;
    }
    card.temporaryKeywords ||= [];
    card.temporaryKeywords.push(keyword);
  });
}

