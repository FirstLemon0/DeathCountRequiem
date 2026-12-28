"use strict";
// Same shuffle and first seat per pair. Change only the CPU level of each seat.
const { createEngineContext } = require("../server/engine-host");
const assert = require("node:assert/strict");
const { context: ctx, api } = createEngineContext();
const ai = ctx.__buddyfightAiApi;
async function run() {
  await api.loadGameData();
  ctx.__BUDDYFIGHT_SERVER__ = false;
  ctx.__BUDDYFIGHT_TEST__ = true;
  ai.setWaitMs(0);
  ai.ui.firstSelect = {value:"0"};
  const challenger = process.env.AI_CHALLENGER || "advanced";
  assert.ok(["advanced","expert"].includes(challenger));
  const baseline = challenger === "expert" ? "advanced" : "intermediate";
  const decks = api.getDeckProfiles();
  const [start=100, count=2, first=0, end=7, offset=0, pool=end] = process.argv.slice(2).map(Number);
  assert.ok([start,count,first,end,offset,pool].every(Number.isSafeInteger));
  assert.ok(count>0 && first>=0 && first<end && end<=pool && pool<=decks.length && offset>=0);
  for(let d=first; d<end; d++) {
    const deck = decks[d].id;
    const opponent = decks[(d+offset)%pool].id;
    api.elements.p1DeckSelect.value = deck;
    api.elements.p2DeckSelect.value = opponent;
    const wins = [0,0];
    let draws = 0;
    for(let seed=start; seed<start+count; seed++) {
      for(const seat of [0,1]) {
        ai.setSeats([true,true]);
        ai.setLevel(baseline);
        ai.setLevel(challenger, seat);
        api.newGame({seed});
        const state = api.getState();
        assert.equal(state.firstSeat,0);
        assert.deepEqual([...state.deckIds],[deck,opponent]);
        for(let i=0;i<8 && ai.hasWork();i++) await ai.pump();
        assert.equal(ai.session.errorCount,0);
        assert.ok(state.winner, JSON.stringify({deck,seed,seat,turn:state.turnCount,phase:state.phase,log:state.log.slice(0,3)}));
        if (state.winnerSeat == null) draws++;
        else if (state.winnerSeat===seat) wins[seat]++;
        if(process.env.TRACE_AI) console.log(state.winnerSeat, state.log.slice().reverse().join("\n"));
      }
    }
    console.log(JSON.stringify({challenger,baseline,deck,opponent,start,games:count*2,wins:wins[0]+wins[1],bySeat:wins,draws}));
  }
}
run().catch(err=>{console.error(err);process.exitCode=1});
