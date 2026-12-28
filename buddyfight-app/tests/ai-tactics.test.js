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
