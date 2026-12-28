"use strict";
const { test, before, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { GameRoom } = require("../server/engine-host");

let state, ai, ctx, own, enemy, initial, room;
const shield = { type: "hand", card: { abilities: [{ effects: [{ op: "nullifyAttack" }] }] } };
function unit(id, power=3000, critical=2, extra={}) {
  return { id, instanceId:id, name:id, type:"monster", power, defense:1000, critical,
    size:1, keywords:[], abilities:[], attributes:[], soul:[], ...extra };
}
before(async () => {
  room = new GameRoom({ seed:41 });
  const deck = (await room.loadData())[0].id;
  room.startGame([deck,deck]);
  ctx = room.context;
  ai = ctx.__buddyfightAiApi;
  state = room.api.getState();
  initial = structuredClone(state);
});
beforeEach(() => {
  Object.assign(state, structuredClone(initial), {active:0, phase:"attack", turnCount:2, attacksThisTurn:0});
  [own,enemy] = state.players;
  ai.setLevel("advanced");
});
function defend(target="fighter", attackers=["left"]) {
  state.pendingAttack = {attackerOwner:0, defender:1, targetOwner:1, targetZone:target,
    targetType:target==="fighter"?"fighter":"monster",
    attackers:attackers.map(zone=>({owner:0,zone,instanceId:own.field[zone].instanceId}))};
  return ai.chooseCounter([shield],1);
}
const best = () => ctx.aiPickBestAction(ai.enumerateAttacks(0))?.key;
test("装備で止まる攻撃には盾を温存する", () => {
  enemy.life=2;
  enemy.field.item2=unit("armor",0,0,{type:"item",defense:5000});
  own.field.left=unit("a");
  assert.equal(defend(),null);
  own.field.left.power=5000;
  assert.equal(defend(),shield);
});
test("宣言中の攻撃者を残り打点に二重計上しない", () => {
  enemy.life=5;
  own.field.left=unit("a",3000,1);
  own.field.right=unit("b",4000,3);
  assert.equal(defend(),null);
  own.field.right.critical=4;
  assert.equal(defend(),shield);
  own.field.right.cannotAttackThisTurn=true;
  assert.equal(defend(),null);
});
test("左右に味方がいても、次の一撃で負けるならセンターを守る", () => {
  enemy.life=3;
  enemy.field.left=unit("side");
  enemy.field.center=unit("wall",1000,1);
  own.field.left=unit("a");
  own.field.right=unit("b",4000,3);
  assert.equal(defend("center"),shield);
  state.turnCount=1;
  assert.equal(defend("center"),null);
});
test("センターへの致死貫通は盾で止める", () => {
  enemy.life=2;
  enemy.field.center=unit("wall",1000,1);
  own.field.left=unit("a",3000,2,{keywords:["penetrate"],used:true});
  assert.equal(defend("center"),shield);
});
test("単騎で通る攻撃に小型を加えれば勝てる", () => {
  enemy.life=4;
  enemy.field.item=unit("armor",0,0,{type:"item",defense:5000});
  own.field.left=unit("a",5000);
  own.field.right=unit("b",1000);
  assert.match(best(),/^link:.*:fighter$/);
  ai.setLevel("beginner");
  assert.equal(best(),"attack:a:fighter");
});
test("単騎で勝てるなら連携しない", () => {
  enemy.life=2;
  own.field.left=unit("a",5000);
  own.field.right=unit("b",1000);
  assert.match(best(),/^attack:/);
});
test("連携攻撃されないモンスターへの空振りを避ける", () => {
  enemy.field.center=unit("wall",1000,1,{defense:6000,keywords:["cannotBeLinkAttacked"]});
  own.field.left=unit("a");
  own.field.right=unit("b");
  assert.equal(best(),undefined);
});
test("最後の盾をチャージせず、重複した盾は利用する", () => {
  const guard=unit("shield",0,0,{type:"spell",defense:0,...shield.card});
  own.gauge=[];
  const monster=unit("a",8000,4);
  own.hand=[guard,monster];
  assert.equal(ai.pickChargeCard(own),monster);
  own.hand.push({...guard,instanceId:"copy"});
  assert.equal(ai.pickChargeCard(own),guard);
  ai.setLevel("beginner");
  assert.equal(ai.pickChargeCard(own),guard);
});
test("三枚でのみ超えられるセンターを突破する。中級と先攻初ターンは対象外", () => {
  enemy.field.center=unit("wall",5000,2,{defense:8000});
  for(const zone of ["left","center","right"]) own.field[zone]=unit(zone);
  assert.match(best(),/^link:.*\+.*\+.*:center$/);
  ai.setLevel("intermediate",0);
  assert.equal(best(),undefined);
  ai.setLevel("advanced",0);
  state.turnCount=1;
  assert.equal(best(),undefined);
});
test("中級は旧上級の二枚連携を維持し初級とは異なる", () => {
  enemy.field.center=unit("wall",5000,2,{defense:6000});
  own.field.left=unit("a");
  own.field.right=unit("b");
  ai.setLevel("intermediate");
  assert.match(best(),/^link:/);
  ai.setLevel("beginner");
  assert.match(best(),/^attack:/);
});
test("上級が除去と強化の対象を選び分ける", () => {
  const ally={owner:0,zone:"left",card:unit("a")};
  const foe={owner:1,zone:"center",card:unit("b")};
  const choose=effect=>ctx.aiChooseSelection([ally,foe],{
    promptSeat:0,aiTargetEffects:[{...effect,target:"$target"}],min:1,max:1
  })[0];
  assert.equal(choose({op:"destroy"}),foe);
  assert.equal(choose({op:"modifyStats",power:3000}),ally);
});
test("防御装備の上限により単騎の方が有利なら連携しない", () => {
  enemy.life=4;
  enemy.field.item=unit("armor",0,0,{type:"item",defense:5000,linkAttackDamageReceivedTo:2});
  own.field.left=unit("a",5000,3);
  own.field.right=unit("b",1000,2);
  assert.equal(best(),"attack:a:fighter");
});

test("超上級は席ごとに独立し、着任時の任意ソウルを活用する", () => {
  ai.setLevel("expert",0);
  assert.equal(ai.getLevel(1),"advanced");
  const entries = [{card:unit("a")},{card:unit("b")}];
  const select = promptSeat => ctx.aiChooseSelection(entries,{
    promptSeat, purpose:"cost", aiLoadSoul:true, min:0, max:2
  });
  assert.equal(select(0).length,2);
  assert.equal(select(1).length,0);
});

test("超上級はゲージを共有する手順を比較し、盤面を変更しない", () => {
  ai.setLevel("expert",0);
  state.phase="main";
  own.hand = [unit("large"),unit("a"),unit("b")];
  own.gauge = [unit("g1"),unit("g2")];
  const actions = own.hand.map((card,i) => ({
    key:"use:"+card.instanceId, score:i ? 8 : 11,
    ability:{cost:[{op:"payGauge",amount:i ? 1 : 2}]}
  }));
  const before = JSON.stringify(state);
  assert.equal(ctx.expertPlanMain(0,actions).key,"use:a");
  assert.equal(JSON.stringify(state),before);
});

test("追加コール時は攻撃できる味方を上書きしない", () => {
  ai.setLevel("expert",0);
  own.field.left=unit("a");
  own.field.right=unit("b",5000,3,{used:true});
  const entries=["left","right"].map(zone=>({zone,card:unit("new")}));
  assert.equal(ctx.aiChooseSelection(entries,{promptSeat:0,aiCallZone:true,min:1,max:1})[0].zone,"right");
});

test("超上級が各ワールドの固有効果を実戦で解決する", async t => {
  const {context,api} = require("../server/engine-host").createEngineContext();
  await api.loadGameData();
  context.__BUDDYFIGHT_SERVER__=false;
  context.__BUDDYFIGHT_TEST__=true;
  const cpu=context.__buddyfightAiApi;
  cpu.setWaitMs(0);
  cpu.ui.firstSelect={value:"0"};
  const original=context.addLog;
  const logs=[];
  context.addLog=(msg,...args)=>{logs.push(msg);return original(msg,...args);};
  for (const [id,pattern,seed=101] of [
    ["bf-h-td01-dragonic-star",/竜装機.*ソウルに入れました/],
    ["recommend-201706-3",/サツキで.*コールしました/],
    ["recommend-201802-4",/サツキGのソウルからコールできる[\s\S]*サツキGで.*コールしました/],
    ["recommend-201605-14",/THE チームワーク.*全てゲージ/,404],
    ["recommend-201605-15",/デウクルーザ.*効果で.*コールしました/,401],
    ["recommend-201612-7",/ロン・リモートにより.*ダメージ/,401],
    ["recommend-201702-14",/凍てつく星辰を配置しました/,401],
    ["recommend-201707-5",/トイレ-でトイレの華子さんを.*コールしました/,401],
    ["recommend-201712-4",/レヴァンティンの能力を解決しました/,402],
    ["recommend-201712-7",/モンスターエッグで.*コールしました/,401],
    ["bf-x-td02-konton-no-shihaisha",/ギアゴッドⅦを.*コールし/,401],
    ["bf-h-sd02-sunshine-heroes",/フィーアを装備しました/,401],
    ["td07-asmodai-gathering",/チェレックス！により.*ダメージを.*減らしました/,404],
    ["recommend-201609-2",/ガガルガリオス.*コールしました/,402],
    ["recommend-201802-16",/アルヴィドルを捨てました。[\s\S]*レヴァンティンの【起動】/,401],
    ["recommend-201804-8",/ヴィルジェン.*捨てました。[\s\S]*ノーヴァの【起動】[\s\S]*ノーヴァのソウルに入れました/,402],
    ["recommend-201507-3",/鬼道 桜吹雪で.*の使用を無効化しました/,501],
    ["recommend-201605-16",/ブレッフェン・ガルドで.*の使用を無効化しました/,503],
    ["recommend-201802-2",/逆天星竜 ジャックナイフで.*のコールを無効化しました/,502],
  ]) await t.test(id,async () => {
    logs.length=0;
    api.elements.p1DeckSelect.value=api.elements.p2DeckSelect.value=id;
    cpu.setSeats([true,true]);
    cpu.setLevel("expert");
    api.newGame({seed});
    for(let i=0;i<8 && cpu.hasWork();i++) await cpu.pump();
    assert.equal(cpu.session.errorCount,0);
    assert.ok(api.getState().winner);
    assert.ok(pattern.test(logs.join("\n")),id);
  });
});

test("必殺技の致死条件がそろったら4ゲージと空きセンターを残す", () => {
  ai.setLevel("expert",0);
  state.phase="main";
  enemy.life=4;
  own.gauge=Array.from({length:4},(_,i)=>unit("g"+i));
  const impact=unit("finish",0,0,{type:"impact",abilities:[{
    kind:"impact",timing:["final"],cost:[{op:"payGauge",amount:4}],
    conditions:[{op:"opponentLifeLte",amount:4},{op:"bothCentersEmpty"}],
    effects:[{op:"dealDamage",player:"opponent",amount:4}]
  }]});
  own.hand=[impact,unit("a"),unit("b")];
  const actions=[
    {key:"call:a:center",score:20},
    {key:"use:b",score:15,ability:{cost:[{op:"payGauge",amount:1}]}},
    {key:"call:a:left",score:5}
  ];
  assert.equal(ctx.expertPlanMain(0,actions).key,"call:a:left");
  enemy.life=5;
  assert.equal(ctx.expertPlanMain(0,actions).key,"call:a:center");
});

test("星合体の組み合わせを自分のレシピだけから抽出する", () => {
  state.deckIds[0]="bf-h-td01-dragonic-star";
  ai.setLevel("expert",0);
  const support=unit("bf-h-td01-0006");
  const host=unit("bf-h-td01-0001");
  own.hand=[support];
  const alone=ctx.expertKeep(0,support);
  own.hand.push(host);
  const paired=ctx.expertKeep(0,support);
  assert.ok(paired > alone);
  enemy.hand=[unit("different")];
  own.deck.reverse();
  assert.equal(ctx.expertKeep(0,support),paired);
});

test("超上級は連携と単騎で攻撃者を二重計上せず、別の二撃で勝つ", () => {
  ai.setLevel("expert",0);
  own.field.left=unit("a",3000,2);
  own.field.right=unit("b",3000,1);
  own.field.center=unit("c",3000,2);
  enemy.life=5;
  const actions=[
    {key:"attack:a:left",score:30},
    {key:"link:a+b:fighter",score:10},
    {key:"attack:a:fighter",score:9},
    {key:"attack:c:fighter",score:9}
  ];
  assert.equal(ctx.expertPlanAttack(0,actions.slice(0,3)).key,"attack:a:left");
  assert.equal(ctx.expertPlanAttack(0,actions).key,"link:a+b:fighter");
  state.turnCount=1;
  assert.equal(ctx.expertPlanAttack(0,actions).key,"attack:a:left");
});

test("設置は同名制限を守り、設置魔法を攻撃者にしない", () => {
  ai.setLevel("expert",0);
  state.phase="main";
  const spell=unit("set",0,0,{type:"spell",keywords:["set"],uniqueSet:true,world:own.hand[0].world});
  own.hand=[spell];
  assert.equal(ctx.expertCanSet(0,spell),true);
  const zone=ctx.firstEmptySetZone(own);
  own.field[zone]={...spell,instanceId:"placed"};
  assert.equal(ctx.expertCanSet(0,spell),false);
  state.phase="attack";
  assert.ok(!ai.enumerateAttacks(0).some(a=>a.key.includes("placed")));
});

test("連携誘発は条件に合う攻撃者と、単騎の致死打点を確認する", () => {
  ai.setLevel("expert",0);
  const a=own.field.left=unit("a");
  own.field.right=unit("b");
  own.field[ctx.firstEmptySetZone(own)]=unit("mission",0,0,{type:"spell",abilities:[{
    id:"mission",kind:"triggered",event:"allyLinkAttack",
    conditions:[{op:"eventAttackersMatch",filter:{attribute:"冒険者"}}]
  }]});
  const links=()=>ai.enumerateAttacks(0).filter(x=>x.key==="link:a+b:fighter");
  assert.equal(links().length,0);
  a.attributes=["冒険者"];
  assert.equal(links().length,1);
  enemy.life=2;
  assert.equal(links().length,0);
});

test("防御分岐のために攻撃前の自軍装備を消費しない", () => {
  ai.setLevel("expert",0);
  const card=unit("wall",0,0,{type:"spell"});
  const ability={id:"guard",kind:"activated",timing:["counter"],
    cost:[{op:"dropOwnFieldCard",amount:1}],script:[{op:"chooseBranch",options:[
      {script:[{op:"draw",amount:1}]},{script:[{op:"preventNextDamage",all:true}]}
    ]}]};
  assert.equal(ctx.expertFieldActions(0,"set",card,[ability]).length,0);
  state.pendingAttack={defender:0,targetType:"fighter"};
  const entries=ability.script[0].options.map(option=>({option}));
  assert.equal(ctx.aiChooseSelection(entries,{promptSeat:0,purpose:"branch",min:1,max:1})[0],entries[1]);
});

test("手札を捨てる場合だけ捨てた時の誘発を優先する", () => {
  ai.setLevel("expert",0);
  const normal={card:unit("plain",1000,1)};
  const reward={card:unit("draw",7000,2,{abilities:[{
    kind:"triggered",event:"discardedFromHand",effects:[{op:"draw",amount:1}]
  }]})};
  const pick=(promptSeat,aiDiscard)=>ctx.aiChooseSelection([normal,reward],{
    promptSeat,aiDiscard,purpose:"cost",min:1,max:1
  })[0];
  assert.equal(pick(0,true),reward);
  assert.equal(pick(0,false),normal);
  assert.equal(pick(1,true),normal);
});

test("モンスター1体をコストにするコールは支払い後のサイズで判断する", () => {
  ai.setLevel("expert",0);
  own.field.left=unit("small",2000,1);
  own.field.right=unit("large",3000,2,{size:2});
  const card=unit("finisher",7000,3,{size:2,type:"impactMonster",
    costs:{call:[{op:"dropOwnMonster",amount:1}]}});
  assert.equal(ctx.expertCallCostChoices(own,card).length,1);
  assert.equal(ctx.expertCallCostChoices(own,card)[0].card,own.field.right);
  assert.ok(ai.scoreCall(0,card,"center")>0);
  assert.ok(ai.scoreCall(1,card,"center")>0);
  ai.setLevel("advanced",0);
  assert.ok(ai.scoreCall(0,card,"center")<0);
});

test("ドロップの条件に合わない除去は温存する", () => {
  ai.setLevel("expert",0);
  own.drop=[];
  enemy.field.left=unit("big",4000,2,{size:3});
  const remove=filter=>[
    {op:"selectCards",var:"t",controller:"opponent",from:"field",filter,amount:1},
    {op:"destroySelected",var:"t"}
  ];
  const ability={script:[{op:"ifCondition",condition:{
    op:"cardCount",controller:"self",pile:"drop",cmp:"gte",amount:1
  },then:remove({}),else:remove({sizeLte:2})}]};
  const targets=()=>ctx.expertRemovalTargets(0,unit("spell"),ability);
  assert.equal(targets().length,0);
  own.drop.push(unit("fuel"));
  assert.equal(targets()[0].card,enemy.field.left);
});
test("超上級は無効化不能の宣言や支払いで敗北する対抗を見送る", () => {
  ai.setLevel("expert",1);
  const spell=unit("draw",0,0,{type:"spell"});
  const ability={id:"cancel",kind:"spell",timing:["counter"],
    conditions:[{op:"pendingActionIsOpponent"},{op:"pendingActionKind",kind:"spell"}],
    cost:[{op:"payLife",amount:2}],effects:[{op:"nullifyPendingAction"}]};
  const card=unit("cancel",0,0,{type:"spell",abilities:[ability],costs:{cast:ability.cost}});
  enemy.hand=[card];
  const counters=[{type:"hand",card,seat:1}];
  state.phase="main";
  state.pendingAction={owner:0,responder:1,kind:"spell",card:spell,counterUsed:{0:null,1:null},
    ability:{kind:"spell",effects:[{op:"draw",amount:2}]}};
  const pick=()=>ai.chooseCounter(counters,1);
  enemy.life=8;
  assert.equal(pick()?.card,card);
  spell.cannotBeNullified=true;
  assert.equal(pick(),null);
  spell.cannotBeNullified=false;
  enemy.life=2;
  assert.equal(pick(),null);
  enemy.life=8;
  state.pendingAction.nullified=true;
  assert.equal(pick(),null);
  state.pendingAction.nullified=false;
  ai.setLevel("advanced",1);
  assert.equal(pick(),null);
});

test("次のチャージで星合体に届く時、素材を残し、致死の盤面なら防御を優先する", () => {
  ai.setLevel("expert",0);
  state.deckIds[0]="bf-h-td01-dragonic-star";
  state.phase="main";
  const host=unit("bf-h-td01-0001",6000,2,{size:3,costs:{call:[{op:"payGauge",amount:3}]}});
  const part=unit("bf-h-td01-0006");
  const spare=unit("spare");
  own.hand=[host,part,spare];
  own.gauge=[unit("g1"),unit("g2")];
  own.life=8;
  const actions=[{key:"call:"+part.instanceId+":center",score:10}];
  assert.equal(ctx.expertSetupPlan(0)?.partner,part);
  assert.equal(ai.pickChargeCard(own),spare);
  assert.equal(ctx.expertPlanMain(0,actions),null);
  enemy.field.left=unit("lethal",6000,8);
  assert.equal(ctx.expertSetupPlan(0),null);
  assert.equal(ctx.expertPlanMain(0,actions).key,actions[0].key);
});

test("相手の魔法使用実績と自分の手札から対抗用のゲージを残す", () => {
  ai.setLevel("expert",0);
  state.phase="main";
  state.deckIds[0]="recommend-201605-16";
  const profile=ai.getDeckProfiles().find(d=>d.id===state.deckIds[0]);
  const [id]=profile.recipe.find(([id])=>ctx.expertProfile(0).get(id)?.roles.has("nullifyPendingAction"));
  const guard=unit(id,0,0,{type:"spell",abilities:[{kind:"spell",timing:["counter"],cost:[{op:"payGauge",amount:2}]}]});
  own.field.left=unit("fighter");
  own.gauge=[unit("g1"),unit("g2")];
  own.hand=[guard];
  enemy.drop=[];
  assert.equal(ctx.expertCounterReserve(0),0);
  enemy.drop=[unit("spell1",0,0,{type:"spell"}),unit("spell2",0,0,{type:"spell"})];
  assert.equal(ctx.expertCounterReserve(0),2);
  const spend={key:"field:fighter",ability:{cost:[{op:"payGauge",amount:1}]},score:3};
  assert.equal(ctx.expertPlanMain(0,[spend]),null);
  enemy.hand=[];
  assert.equal(ctx.expertCounterReserve(0),2);
});

test("追加装備の起点を来ターン装備するため、モンスター不在の条件を保つ", () => {
  ai.setLevel("expert",0);
  state.phase="main";
  const sword=unit("blade",5000,2,{type:"item",allowExtraItemEquip:{filter:{}},
    costs:{equip:[{op:"payGauge",amount:2}]},
    equipConditions:[{op:"cardCount",controller:"self",pile:"field",filter:{cardType:"monster"},cmp:"lte",amount:0}]});
  own.gauge=[unit("g1")];
  own.hand=[sword,unit("body")];
  const actions=[{key:"call:body:center",score:12}];
  assert.equal(ctx.expertPlanMain(0,actions),null);
  own.gauge.push(unit("g2"));
  assert.equal(ctx.expertPlanMain(0,[...actions,{key:"equip:blade",score:10}]).key,"equip:blade");
});

test("場の発動条件が満たされない登場時除去を過大評価しない", () => {
  const card=unit("ninja",4000,1,{abilities:[{kind:"triggered",event:"enter",
    conditions:[{op:"ownFieldCardExists",filter:{attribute:"忍法"}}],
    target:{type:"fieldCard",controller:"opponent",filter:{cardType:"monster"}},
    effects:[{op:"destroy",target:"$target"}]}]});
  const action={owner:0,kind:"call",card};
  enemy.field.left=unit("victim");
  assert.equal(ctx.expertActionThreat(action,1),1);
  own.field[ctx.firstEmptySetZone(own)]=unit("support",0,0,{type:"spell",attributes:["忍法"]});
  assert.ok(ctx.expertActionThreat(action,1)>1);
  enemy.field.left=null;
  assert.equal(ctx.expertActionThreat(action,1),1);
});

test("超上級の先読みはセンター突破後の二撃を残し、実盤面を変更しない", () => {
  ai.setLevel("expert",0);
  own.field.left=unit("breaker",6000,1);
  own.field.right=unit("ace",6000,3,{keywords:["doubleAttack"]});
  enemy.field.center=unit("wall",1000,1,{defense:5000});
  enemy.life=6;
  enemy.hand=[];
  const actions=ai.enumerateAttacks(0);
  const prior=actions.find(a=>a.key==="attack:ace:center");
  assert.ok(prior);
  prior.score=Math.max(...actions.map(a=>a.score))+1;
  const before=JSON.stringify(state);
  assert.equal(ctx.expertPlanAttack(0,actions).key,"attack:breaker:center");
  assert.equal(JSON.stringify(state),before);
  own.field.right.doubleAttackUsed=true;
  assert.equal(ctx.expertPlanAttack(0,actions),prior);
  own.field.right.doubleAttackUsed=false;
  enemy.field.center.keywords=["soulguard"];
  enemy.field.center.soul=[unit("soul")];
  assert.equal(ctx.expertPlanAttack(0,actions),prior);
});

test("超上級は盾1枚で止まる連携と単騎二撃を比較し、非公開領域を読まない", () => {
  ai.setLevel("expert",0);
  own.field.left=unit("a");
  own.field.right=unit("b");
  enemy.life=2;
  const actions=["link:a+b:fighter","attack:a:fighter","attack:b:fighter"].map(key=>({key,score:10}));
  enemy.hand=[];
  assert.equal(ctx.expertPlanAttack(0,actions),actions[0]);
  enemy.hand=[shield.card];
  const forecast=()=>ctx.expertAttackForecast(0,actions,actions[0]);
  const expected=forecast();
  assert.equal(expected.action,actions[1]);
  assert.ok(expected.guarded>=1000 && expected.risk>0);
  const hidden=cards=>new Proxy(cards,{get(target,key){
    if(key==="length") return target.length;
    throw Error("非公開情報を参照 "+String(key));
  }});
  enemy.hand=hidden([unit("other")]);
  enemy.deck=hidden([unit("secret")]);
  state.deckIds=hidden(["own","secret"]);
  assert.deepEqual(forecast(),expected);
  assert.equal(ctx.expertPlanAttack(0,actions),actions[1]);
});

test("超上級は単騎無効化耐性とセンター貫通を先読みに含める", () => {
  ai.setLevel("expert",0);
  own.field.left=unit("a",4000,3);
  own.field.right=unit("b",4000,2,{keywords:["singleAttackCannotBeNullified","penetrate"]});
  enemy.life=2;
  enemy.hand=[unit("unknown")];
  enemy.field.center=unit("wall",1000,1,{keywords:["soulguard"],soul:[unit("soul")]});
  const actions=ai.enumerateAttacks(0);
  const prior=actions.find(a=>a.key==="attack:a:center");
  prior.score=100;
  const f=ctx.expertAttackForecast(0,actions,prior);
  assert.equal(f.action.key,"attack:b:center");
  assert.ok(f.guarded>=1000);
  assert.equal(ctx.expertPlanAttack(0,actions),f.action);
});

test("反撃で失う多回攻撃を追撃に数えず、探索は3回までに収める", () => {
  ai.setLevel("expert",0);
  own.field.left=unit("ace",5000,2,{keywords:["quadrupleAttack"]});
  enemy.field.center=unit("wall",3000,1,{keywords:["soulguard"],soul:[unit("soul")]});
  enemy.hand=[];
  const actions=[{key:"attack:ace:center",score:10}];
  const read=()=>ctx.expertAttackForecast(0,actions,actions[0]);
  enemy.life=4;
  assert.ok(read().open<1000);
  enemy.life=2;
  assert.ok(read().open>=1000);
  enemy.field.center.keywords.push("counterattack");
  assert.ok(read().open<1000);
});

test("メイン先読みはチャージ後に初めて払えるコールを読み、未知の手札と山札を参照しない", () => {
  ai.setLevel("expert",0);
  state.phase="main";
  const charge=unit("charge",0,0,{type:"spell"});
  const ace=unit("ace",6000,3,{costs:{call:[{op:"payGauge",amount:2}]}});
  own.hand=[charge,ace,unit("other")];
  own.gauge=[unit("g")];
  enemy.life=3;
  const actions=[
    {key:"use:other",score:14,ability:{cost:[{op:"payGauge",amount:1}]}},
    {key:"use:charge",score:5,ability:{effects:[{op:"putTopDeckToGauge",amount:1}]}}
  ];
  const before=JSON.stringify(state);
  assert.equal(ctx.expertPlanMain(0,actions).key,"use:charge");
  assert.equal(JSON.stringify(state),before);
  const hide=cards=>new Proxy(cards,{get(target,k){
    if(k==="length") return target.length;
    throw Error("非公開情報を参照 "+String(k));
  }});
  own.deck=hide(own.deck);
  enemy.deck=hide(enemy.deck);
  enemy.hand=hide(enemy.hand);
  state.deckIds=new Proxy(state.deckIds,{get(t,k){
    if(k==="1") throw Error("相手レシピを参照");
    return t[k];
  }});
  assert.equal(ctx.expertPlanMain(0,actions).key,"use:charge");
  actions[1].ability.effects[0].amount=0;
  assert.equal(ctx.expertPlanMain(0,actions).key,"use:other");
});

test("メイン先読みでコール→星合体→空いたサイズで再展開できる", () => {
  ai.setLevel("expert",0);
  state.phase="main";
  const host=own.field.center=unit("host",5000,2,{size:2,attributes:["ネオドラゴン"]});
  const part=unit("part",1000,1,{abilities:[{
    id:"fusion",kind:"activated",timing:["main"],conditions:[{op:"sourceZoneIn",zones:["left","right"]}],
    target:{controller:"self",filter:{attribute:"ネオドラゴン"}},
    effects:[{op:"moveSelfToTargetSoul"}]
  }],soulContinuous:[{op:"modifyStats",critical:1}]});
  const ace=unit("ace",5000,3);
  own.hand=[part,ace];
  enemy.life=6;
  const actions=[part,ace].map((card,i)=>({kind:"call",id:card.id,card,slot:"left",gauge:0,score:8+i,
    action:{key:"call:"+card.id+":left"}}));
  const result=ctx.expertMainForecast(0,actions,0,0,true);
  assert.deepEqual(Array.from(result.board.line),["call:part:left","field:part:fusion","call:ace:left"]);
  assert.equal(result.board.free,0);
  assert.equal(result.board.hand,0);
  assert.equal(result.board.field.center.soul,1);
  assert.equal(result.damage,6);
  assert.equal(host.soul.length,0);
  assert.equal(host.critical,2);
});

test("着任後の起動コストでレストした戦艦を攻撃に数えない", () => {
  ai.setLevel("expert",0);
  state.phase="main";
  const ship=unit("ship",6000,3,{size:5,keywords:["arrival"],abilities:[{
    id:"boost",kind:"activated",timing:["main"],cost:[{op:"restSource"}],
    effects:[{op:"putTopDeckToGauge",amount:1}]
  }]});
  own.hand=[ship];
  const read=()=>ctx.expertMainForecast(0,[{card:ship,id:"ship",kind:"arrive",slot:"item",
    action:{key:"arrive:ship"},score:10,gauge:1}],1,0,true);
  enemy.life=3;
  let result=read();
  assert.equal(result.board.line.length,1);
  assert.equal(result.damage,3);
  assert.equal(result.board.gauge,0);
  enemy.life=10;
  result=read();
  assert.equal(result.board.line.length,2);
  assert.equal(result.board.gauge,1);
  assert.equal(result.damage,0);
  assert.equal(result.board.free,3);
});

test("メイン先読みは勝ち筋を消す単独の起動を見送り、レストが安全なら使う", () => {
  ai.setLevel("expert",0);
  state.phase="main";
  enemy.hand=[];
  own.field.left=unit("attacker",5000,3);
  const actions=[{key:"field:attacker::charge",score:6,ability:{
    kind:"activated",cost:[{op:"restSource"}],effects:[{op:"putTopDeckToGauge",amount:1}]
  }}];
  enemy.life=3;
  assert.equal(ctx.expertPlanMain(0,actions),null);
  enemy.life=6;
  assert.equal(ctx.expertPlanMain(0,actions),actions[0]);
});

test("メイン先読みは同名ターン制限と対抗用ゲージを共有する", () => {
  ai.setLevel("expert",0);
  state.phase="main";
  own.hand=[unit("a"),unit("b")];
  const candidates=own.hand.map(card=>({kind:"use",id:card.id,card,score:5,gauge:1,
    action:{key:"use:"+card.id,ability:{kind:"spell",limit:{scope:"turn",key:"shared"}}}}));
  const forecast=()=>ctx.expertMainForecast(0,candidates,2,1,true);
  assert.equal(forecast().board.line.length,1);
  candidates[1].action.ability.limit.key="second";
  assert.equal(forecast().board.gauge,1);
  assert.equal(ctx.expertMainForecast(0,candidates,2,0,true).board.gauge,0);
});

test("メイン先読みは相手の公開打点で致死になるライフ支払いを見送る", () => {
  ai.setLevel("expert",0);
  state.phase="main";
  own.life=4;
  own.hand=[unit("cost")];
  enemy.field.left=unit("threat",5000,3);
  const actions=[{key:"use:cost",score:5,ability:{cost:[{op:"payLife",amount:1}]}}];
  assert.equal(ctx.expertPlanMain(0,actions),null);
  own.field.center=unit("wall");
  assert.equal(ctx.expertPlanMain(0,actions),actions[0]);
});

test("超上級だけが多回攻撃の残りを盾の判断に含める", () => {
  enemy.life=6;
  own.field.left=unit("multi",5000,2,{used:true,keywords:["tripleAttack"]});
  state.active=0;
  state.attacksThisTurn=1;
  assert.equal(defend(),null);
  ai.setLevel("expert",1);
  assert.equal(defend(),shield);
  own.field.left.tripleAttackStandCount=1;
  assert.equal(defend(),null);
  own.field.left.tripleAttackStandCount=0;
  own.field.left.cannotStandThisTurn=true;
  assert.equal(defend(),null);
});

test("フェイズ終了対抗は最初のダメージとライフコストを受けられるときだけ選ぶ", () => {
  ai.setLevel("expert",1);
  state.active=0;
  state.attacksThisTurn=1;
  const end=unit("end",0,0,{type:"spell",abilities:[{kind:"spell",timing:["counter"],
    conditions:[{op:"isFirstBattleEndWindow"}],cost:[{op:"payLife",amount:2}],
    effects:[{op:"endAttackPhase"}]}]});
  enemy.hand=[end];
  enemy.life=6;
  own.field.left=unit("a",5000,2,{used:true});
  own.field.right=unit("b",5000,2,{keywords:["doubleAttack"]});
  defend();
  const counter={type:"hand",card:end,seat:1};
  assert.equal(ai.chooseCounter([counter],1),counter);
  enemy.life=4;
  assert.equal(ai.chooseCounter([counter],1),null);
  enemy.life=6;
  own.field.right.used=true;
  assert.equal(ai.chooseCounter([counter],1),null);
});

test("必殺重ねコールのために補充するゲージを読み、ライフリンク死は避ける", () => {
  ai.setLevel("expert",0);
  state.phase="main";
  own.gauge=[unit("g1"),unit("g2"),unit("g3")];
  const base=unit("base",4000,2,{attributes:["魔王"],keywords:["lifeLink2"],size:3,
    costs:{call:[{op:"payGauge",amount:2}]},abilities:[{kind:"triggered",event:"enter",
    effects:[{op:"moveGaugeToDeckAndShuffle"},{op:"putTopDeckToGauge",amount:3}]}]});
  const finish=unit("finish",6000,3,{type:"impactMonster",size:3,callStack:{filter:{attribute:"魔王"}},
    costs:{call:[{op:"payGauge",amount:3}]}});
  own.hand=[base,finish,unit("rival",4000,2,{size:3})];
  const actions=[{key:"call:base:center",score:10},{key:"call:rival:center",score:16}];
  assert.equal(ctx.expertPlanMain(0,actions),actions[0]);
  own.life=2;
  assert.equal(ctx.expertPlanMain(0,actions),actions[1]);
  own.field.center=base;
  assert.ok(ctx.aiScoreCall(0,finish,"center",{stack:true})<0);
});

test("全体破壊の前に捨て札誘発を使い切らず、優勢な盤面なら起動を見送る", () => {
  ai.setLevel("expert",0);
  state.phase="main";
  own.field.set=unit("wipe",0,0,{type:"spell"});
  const reward=unit("reward",2000,1,{abilities:[{kind:"triggered",event:"discardedFromHand",
    effects:[{op:"draw",amount:1}]}]});
  own.hand=[reward];
  enemy.hand=[];
  enemy.field.left=unit("threat");
  const reset={key:"field:wipe::clear",score:3,ability:{effects:[
    {op:"discardAllHand",player:"self"},{op:"discardAllHand",player:"opponent"},{op:"destroy",scope:"all"}
  ]}};
  assert.equal(ctx.expertPlanMain(0,[reset,{key:"call:reward:left",score:20}]),reset);
  own.field.left=unit("ace",6000,4);
  enemy.life=4;
  assert.equal(ctx.expertPlanMain(0,[reset]),null);
});

test("超上級は空の場に出せる最後の1枚をチャージせず、山札切れを避ける", () => {
  ai.setLevel("expert",0);
  state.phase="charge";
  own.gauge=[];
  const caller=unit("sole");
  own.hand=[caller];
  assert.equal(ai.pickChargeCard(own),null);
  const spare=unit("spare",0,0,{type:"spell"});
  own.hand.push(spare);
  caller.costs={call:[{op:"payGauge",amount:1}]};
  assert.equal(ai.pickChargeCard(own),spare);
  own.deck=[unit("last")];
  assert.equal(ai.pickChargeCard(own),null);
});

test("先攻の攻撃済みターンはファイナルで追加攻撃を宣言しない", () => {
  ai.setLevel("expert",0);
  state.phase="final";
  state.turnCount=1;
  state.attacksThisTurn=1;
  own.field.left=unit("finisher",6000,3,{type:"impactMonster"});
  assert.equal(ai.enumerateAttacks(0).length,0);
  state.turnCount=2;
  assert.ok(ai.enumerateAttacks(0).length);
});
