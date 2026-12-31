import {decide, fraction, formatCredit} from '../lib/quartermaster.ts';

const names = ['Alex','Blair','Casey'];

const classes = ['warrior','mage','druid'];

const modes = {
  ordinary: 'Main spec has priority. Offspec counts only when nobody clicks Need.',
  prized: 'Alex is a recruit. Blair and Casey qualify for prized loot. Qualified players go first within each spec group.',
  offspec: 'All three start with Offspec. Try changing one to Need to see main-spec priority.'
};

const choices = (name, label, values) => `<label><small>${label}</small><select aria-label="${name} ${label}">${values.map(value=>`<option>${value}</option>`).join('')}</select></label>`;

function startLootCalculator() {
  const calc = document.querySelector('.calc');
  const players = calc.querySelector('.players');
  const strip = calc.querySelector('.strip');
  let mode;
  let drop;

  players.innerHTML = names.map((name,i)=>`<div class="player">
<strong class="person-label"><span class="face ${classes[i]}"></span>${name}</strong>
${choices(name,'Claim',['Need','Offspec','Pass'])}
<div><small>Starting credit</small><div class="adjust"><button aria-label="Lower ${name} credit" data-change="-1">−</button><output>0</output><button aria-label="Raise ${name} credit" data-change="1">+</button></div></div>
${choices(name,'Turn',[1,2,3])}</div>`).join('');

  const rows = [...players.children];
  const turns = rows.map(row=>row.querySelectorAll('select')[1]);
  let setup;
  let ledger;
  const records = new Map();

  function activeLedger() {
    if (setup.some(person => person.claim === 'Need')) return mode === 'prized' ? 'Prized main spec' : 'Ordinary main spec';

    if (setup.some(person => person.claim === 'Offspec')) return 'Offspec';

    return ledger;
  }

  function award(before) {
    let eligible=before.filter(person=>person.claim==='Need');

    if (!eligible.length) eligible=before.filter(person=>person.claim==='Offspec');

    if (mode==='prized' && eligible.some(person=>person.name!=='Alex')) eligible=eligible.filter(person=>person.name!=='Alex');

    if (!eligible.length) return {before,after:before,reason:'Everyone passed. Credit and turns stay the same.'};

    if (eligible.length===1) return {before,after:before,winner:eligible[0].name,reason:'Only one claim qualifies. The item costs no credit and the turn order stays the same.'};
    const result=decide(eligible);
    const winner=eligible.find(person=>person.name===result.winner);

    const after=before.map(person=>{
      const credit=result.after.find(other=>other.name===person.name)?.credit ?? person.credit;
      let turn=person.turn;

      if (person===winner) turn=before.length;
      else if (turn>winner.turn) turn--;

      return {...person,credit,turn};
    });

    const reason=result.reason==='turn' ? `${new Intl.ListFormat('en').format(result.leaders)} tie on credit. ${winner.name} has the earliest turn.` : `${winner.name} has the most credit among eligible claims.`;

    return {winner:winner.name,before,after,reason:`${reason} On delivery, each eligible player gains 1/${eligible.length}. ${winner.name} spends 1 and moves to the back.`};
  }

  function render() {
    let before=setup.map(person=>({...person,credit:fraction(person.thirds,3)}));
    const series=[];

    for(let i=0;i<3;i++){
      const result=award(before);
      series.push(result);
      before=result.after;
      const button=strip.children[i];
      button.querySelector('strong').textContent=result.winner || 'Pass';
      button.setAttribute('aria-pressed',String(i===drop));
    }

    const result=series[drop];
    const hasNeed = setup.some(person => person.claim === 'Need');

    function status(person) {
      if (person.claim === 'Pass') return 'Passed';

      if (person.claim === 'Offspec' && hasNeed) return 'Main spec first';

      if (mode === 'prized' && person.name === 'Alex' && result.winner !== 'Alex') return 'Qualified first';

      return 'Eligible';
    }

    const balances=result.before.map((person,i)=>`<div class="delta ${person.name===result.winner?'best':''}"><strong>${person.name}<small>${status(person)}</small></strong><span>${formatCredit(person.credit)} → ${formatCredit(result.after[i].credit)}</span><span>${person.turn} → ${result.after[i].turn}</span></div>`).join('');
    calc.querySelector('#answer').innerHTML=`<div class="eyebrow">${result.winner ? ledger + " ledger" : "No claims"}, Drop ${drop+1}</div><h3>${result.winner ? result.winner+' wins' : 'No award'}</h3><p>${result.reason}</p><div class="delta labels"><span>Raider</span><span>Credit</span><span>Turn</span></div>${balances}`;
    calc.querySelector('#advance').textContent=drop===2?'First drop ↺':'Next drop →';
  }

  function sync() {
    const next = activeLedger();

    if (next !== ledger) {
      records.set(ledger,setup);
      const saved = records.get(next);
      setup = setup.map(({name,claim},i) => ({name,claim,thirds:saved?.[i].thirds ?? 0,turn:saved?.[i].turn ?? i+1}));
      ledger = next;
    }

    drop=0;
    rows.forEach((row,i)=>{
      const person=setup[i];
      row.querySelector('select').value=person.claim;
      turns[i].value=String(person.turn);
      row.querySelector('output').textContent=formatCredit(fraction(person.thirds,3));
      row.querySelectorAll('button').forEach(button=>button.disabled=Math.abs(person.thirds+Number(button.dataset.change))>3);
    });
    render();
  }

  function reset(value){
    mode=value;
    records.clear();
    ledger=undefined;
    setup=names.map((name,i)=>({name,thirds:0,turn:i+1,claim:mode==='offspec'?'Offspec':'Need'}));
    calc.querySelector('#category').textContent=modes[mode];
    calc.querySelectorAll('[data-mode]').forEach(button=>button.setAttribute('aria-pressed',String(mode===button.dataset.mode)));
    sync();
  }

  rows.forEach((row,i)=>{
    row.querySelector('select').onchange=event=>{setup[i].claim=event.target.value;sync()};

    turns[i].onchange=()=>{
      const other=setup.find(person=>person.turn===Number(turns[i].value));
      [other.turn,setup[i].turn]=[setup[i].turn,other.turn];
      sync();
    };

    row.querySelectorAll('button').forEach(button=>button.onclick=()=>{setup[i].thirds+=Number(button.dataset.change);sync()});
    const button=document.createElement('button');
    button.innerHTML=`<small>Drop ${i+1}</small><strong></strong>`;
    button.onclick=()=>{drop=i;render()};

    strip.append(button);
  });

  calc.querySelectorAll('[data-mode]').forEach(button=>button.onclick=()=>reset(button.dataset.mode));

  calc.querySelector('#reset').onclick=()=>reset(mode);

  calc.querySelector('#advance').onclick=()=>{drop=(drop+1)%3;render()};

  reset('ordinary');
}

startLootCalculator();
