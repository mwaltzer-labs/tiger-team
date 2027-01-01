import { ADDON_SHOT_VERSION, shotDialogHtml } from "@tiger/ui/addon-shots";

const SHOT_QUERY = `?v=${ADDON_SHOT_VERSION}`;

export const HANDBOOK_PATH = "/officers/handbook";

const STYLES = `
.handbook h3{font-size:var(--text-lead);margin:var(--space-6) 0 var(--space-3)}
.handbook .addon-note h3{margin:0 0 var(--space-1)}
.handbook .addon-sec{scroll-margin-top:var(--space-4)}
.handbook .addon-sec>p{max-width:var(--measure);margin:0 0 var(--space-4)}
.handbook .addon-sec>dl+p{margin-top:var(--space-5)}
.handbook code{font-size:.92em;padding:.08em .35em;background:var(--raise);border:1px solid var(--line);white-space:nowrap}
.handbook .shot{margin:var(--space-6) 0}
.handbook .handbook-small{max-width:33rem}
.handbook-nav ul{display:flex;flex-wrap:wrap;gap:0 var(--space-6);list-style:none;margin:0;padding:0}
.handbook-nav a{display:inline-flex;align-items:center;min-height:44px}
.handbook-marked{position:relative}
.handbook-pin{flex:none;width:1.7rem;height:1.7rem;border-radius:50%;background:var(--accent);color:var(--bg);font:700 1rem/1.7rem var(--font-display);text-align:center}
.handbook-marked .handbook-pin{position:absolute;transform:translate(-50%,-50%);box-shadow:0 0 0 3px var(--bg);pointer-events:none}
.handbook-key{display:grid;gap:var(--space-3);list-style:none;margin:0;padding:0;max-width:var(--measure)}
.handbook-key li{display:grid;grid-template-columns:1.7rem minmax(0,1fr);gap:var(--space-3)}
@media (max-width:640px){.handbook-marked .handbook-pin{width:1.25rem;height:1.25rem;font-size:.8rem;line-height:1.25rem;box-shadow:0 0 0 2px var(--bg)}.m .handbook .addon-topics .addon-topic{grid-template-columns:minmax(0,1fr)}}
`;

export const HANDBOOK_HTML = `<style>${STYLES}</style><div class="addon-wrap handbook" data-shot-set data-label="Handbook">
<nav class="handbook-nav" aria-label="Sections"><ul>
<li><a href="#setup">Set up your PC</a></li><li><a href="#practice">Practice</a></li><li><a href="#raid">Hand out loot</a></li><li><a href="#fix">Fix a mistake</a></li><li><a href="#after">After the raid</a></li><li><a href="#gear">Check gear</a></li><li><a href="#rules">Loot rules</a></li></ul></nav>
<section class="addon-sec" id="setup" aria-labelledby="handbook-setup"><div class="addon-sec-head"><h2 id="handbook-setup">Set up your PC</h2></div>
<p>Do this once, before raid day. It takes the place of the normal addon installer.</p>
<ol class="addon-steps">
<li>Open <a href="/officers/addon">tigerteam.gg/officers/addon</a> and sign in with Discord.</li>
<li>Download the uploader and open it. On a Mac, the page shows a few extra steps for the first time.</li>
<li>Your browser opens a page. Click <strong>Link this PC</strong>.</li>
<li>Log in to WoW and type <code>/qm</code>. The Tiger Team window opens.</li>
</ol>
<p>The uploader installs the addon, keeps it up to date, and sends the loot records after you log out.</p>
<figure class="shot shot-lead handbook-small"><a class="shot-open" data-shot href="/images/handbook/uploader.webp" data-base="/images/handbook/uploader.webp"><img src="/images/handbook/uploader.webp" width="1410" height="1500" alt="The officer page with the orange download button and the three setup steps" loading="lazy" decoding="async"><span class="visually-hidden"> View larger</span></a><figcaption>The uploader page. Version numbers change over time.</figcaption></figure>
</section>

<section class="addon-sec" id="practice" aria-labelledby="handbook-practice"><div class="addon-sec-head"><h2 id="handbook-practice">Practice first</h2></div>
<p>Try these before your first raid as loot master.</p>
<ul class="addon-steps">
<li><code>/qm demo</code> lets you run fake loot alone. Nothing is saved. Click <strong>Exit demo</strong> when you finish.</li>
<li><code>/qm test</code> sends sample items to the real raid group so everyone can click. No items change hands. Type <code>/qm test stop</code> to end it.</li>
</ul>
</section>

<section class="addon-sec" id="raid" aria-labelledby="handbook-raid"><div class="addon-sec-head"><h2 id="handbook-raid">Hand out loot</h2></div>
<p>You must be the master looter. Without one, the raid leader runs loot.</p>
<ol class="addon-steps">
<li><strong>Open the boss corpse or chest.</strong> Every raider gets the claim window for 30 seconds. Make your own choice too.</li>
<li><strong>Wait for claims to close.</strong> The window closes early if everyone has answered. No answer counts as Pass.</li>
<li><strong>Check the name, then click Give.</strong> Wait until the addon confirms the delivery before you give the next item.</li>
<li><strong>Log out after the raid.</strong> The records are sent only after WoW saves them.</li>
</ol>
<figure class="shot shot-lead handbook-small"><a class="shot-open" data-shot href="/images/addon/loot-claim.webp${SHOT_QUERY}" data-base="/images/addon/loot-claim.webp${SHOT_QUERY}"><img src="/images/addon/loot-claim.webp${SHOT_QUERY}" width="840" height="436" alt="The claim window with Need, Offspec and Pass buttons and a countdown at 17 seconds" loading="lazy" decoding="async"><span class="visually-hidden"> View larger</span></a><figcaption>What raiders see. They can change their choice until the timer ends.</figcaption></figure>
<figure class="shot shot-lead"><div class="handbook-marked"><a class="shot-open" data-shot href="/images/addon/loot-master-full.webp${SHOT_QUERY}" data-base="/images/addon/loot-master-full.webp${SHOT_QUERY}"><img src="/images/addon/loot-master-full.webp${SHOT_QUERY}" width="1462" height="1207" alt="The Loot page with three items, their winners, and the list of claims" loading="lazy" decoding="async"><span class="visually-hidden"> View larger</span></a><span class="handbook-pin" style="left:41.3%;top:15.6%">1</span><span class="handbook-pin" style="left:82%;top:15.6%">2</span><span class="handbook-pin" style="left:82%;top:29.1%">3</span><span class="handbook-pin" style="left:98.2%;top:42.5%">4</span></div><figcaption>Your view on the Loot page. All names in these pictures are examples.</figcaption></figure>
<ul class="handbook-key">
<li><span class="handbook-pin">1</span><span><strong>The winner</strong>, with the reason next to it. <em>Waiting</em> means that an earlier item must be delivered first.</span></li>
<li><span class="handbook-pin">2</span><span><strong>Give</strong> sends the item to the winner.</span></li>
<li><span class="handbook-pin">3</span><span><strong>Give to player</strong> is for an item nobody claimed. Trade the item first. Then choose the player, click <strong>Review trade</strong>, and click <strong>Confirm trade</strong>. Nobody’s credit changes.</span></li>
<li><span class="handbook-pin">4</span><span><strong>Pass</strong> removes a claim before delivery, for a factual reason only. See the next section.</span></li>
</ul>
</section>

<section class="addon-sec" id="fix" aria-labelledby="handbook-fix"><div class="addon-sec-head"><h2 id="handbook-fix">Fix a mistake</h2></div>
<div class="addon-note"><h3>Fix facts, never results</h3><p>You can’t pick a different winner, and you can’t edit credit by hand. You correct what really happened, and the correction stays on record.</p></div>

<h3>During the raid</h3>
<dl class="addon-topics">
<div class="addon-topic"><dt>Someone clicked the wrong button</dt><dd>They change it before the 30 seconds end. After that, Need can’t become Offspec.</dd></div>
<div class="addon-topic"><dt>The winner already has the item, or it breaks their set bonus</dt><dd>Before you give it, click <strong>Pass</strong> next to their name and confirm. The addon picks again. <strong>Undo</strong> puts the claim back.</dd></div>
<div class="addon-topic"><dt>Someone can’t click, or has no addon</dt><dd>Within the 30 seconds, click <strong>Proxy claim</strong>, find the item, and enter the choice they tell you.</dd></div>
<div class="addon-topic"><dt>The winner went offline</dt><dd>Keep the item. They still win if they come back. If they are not back when the raid ends, click <strong>Raid ended: reassign</strong>.</dd></div>
<div class="addon-topic"><dt>You have to leave, or you disconnect</dt><dd>Another officer with the uploader clicks <strong>Take over loot</strong>, then <strong>Confirm transfer</strong>. You can also make them master looter.</dd></div>
</dl>

<h3>After the raid, in Discord</h3>
<dl class="addon-topics">
<div class="addon-topic"><dt>The item went to the wrong person</dt><dd>If the game still allows it, have them trade it to the winner. Then use <code>/officer loot incident</code>. Pick the award under <strong>copy</strong>, and set <strong>kind</strong> to Wrong delivery.</dd></div>
<div class="addon-topic"><dt>A winner never got their item</dt><dd>Use <code>/officer loot incident</code> with <strong>kind</strong> set to Not delivered.</dd></div>
<div class="addon-topic"><dt>An award is missing from the records</dt><dd>First wait for the raid to settle. Then use <code>/officer loot record</code> with the item, member, boss and reason. If no addon upload ever arrived, this works 6 hours after the raid ends. It adds the item to the loot log and does not change credit.</dd></div>
<div class="addon-topic"><dt>You dealt with a problem</dt><dd>Use <code>/officer loot incidents</code> to find its number. Then close it with <code>/officer loot resolve</code> and write what you did. You can do this only once for each problem, so check the text first.</dd></div>
</dl>
<p>You can also ask the bot in officer chat, in normal words: <em>“Record a wrong delivery: the Band of Accuria from last night went to Casey, but Blair won it.”</em></p>
<figure class="shot shot-lead"><a class="shot-open" data-shot href="/images/handbook/records.webp" data-base="/images/handbook/records.webp"><img src="/images/handbook/records.webp" width="1460" height="1203" alt="The Records page with example corrections, bench marks and incidents" loading="lazy" decoding="async"><span class="visually-hidden"> View larger</span></a><figcaption>Records in the addon shows past corrections and incidents. You can read them here, but you add them in Discord. These entries are made up. An incident never changes anyone’s credit.</figcaption></figure>
</section>

<section class="addon-sec" id="after" aria-labelledby="handbook-after"><div class="addon-sec-head"><h2 id="handbook-after">After the raid</h2></div>
<p>Records settle about 10 minutes after the scheduled end, and at least 5 minutes after the last upload. Then do two things.</p>
<h3>Sort the new drops</h3>
<ol class="addon-steps">
<li>Open <a href="/officers/prized">tigerteam.gg/officers/prized</a>.</li>
<li>Click <strong>Prized</strong> for the few items that people really chase.</li>
<li>Click <strong>Mark all ordinary</strong> for the rest. Do the prized ones first.</li>
</ol>
<p>Changes start with the next raid. Each raid locks its list 30 minutes before it starts. Only you and the Guild Master can change this page.</p>
<figure class="shot shot-lead handbook-small"><a class="shot-open" data-shot href="/images/handbook/prized.webp" data-base="/images/handbook/prized.webp"><img src="/images/handbook/prized.webp" width="1410" height="1950" alt="The prized loot page with new drops to review and the published prized list" loading="lazy" decoding="async"><span class="visually-hidden"> View larger</span></a><figcaption>Example items. Use the box at the bottom to add an item before it ever drops.</figcaption></figure>
<h3>Check the history</h3>
<p>Type <code>/reload</code> after the next sync, then open <strong>History</strong> in the addon. Compare it with what you remember. If something is wrong, go to <a href="#fix">Fix a mistake</a>.</p>
<figure class="shot shot-lead"><a class="shot-open" data-shot href="/images/handbook/history.webp" data-base="/images/handbook/history.webp"><img src="/images/handbook/history.webp" width="1460" height="1203" alt="The History page with date, item, winner, kind, claims, credit and boss" loading="lazy" decoding="async"><span class="visually-hidden"> View larger</span></a><figcaption>“None” under Credit means that the win was free.</figcaption></figure>
</section>

<section class="addon-sec" id="gear" aria-labelledby="handbook-gear"><div class="addon-sec-head"><h2 id="handbook-gear">Check gear</h2></div>
<ol class="addon-steps">
<li>In the raid, open <strong>Checks</strong> and click <strong>Run pull check</strong>. <strong>Problems</strong> lists who needs attention.</li>
<li>Open the <strong>Gear check</strong> tab for empty slots, missing enchants and broken items.</li>
<li>Between raids, ask the bot: <em>“What enchants is Blair missing, and who can make them?”</em></li>
</ol>
<p>The bot knows a character’s gear only after that player has run the current addon and logged out once. This is new, so many characters may have no scan yet.</p>
<figure class="shot shot-lead"><a class="shot-open" data-shot href="/images/addon/raid-checks-full.webp${SHOT_QUERY}" data-base="/images/addon/raid-checks-full.webp${SHOT_QUERY}"><img src="/images/addon/raid-checks-full.webp${SHOT_QUERY}" width="1462" height="1207" alt="The Checks page listing raiders with low durability, missing buffs or an old addon" loading="lazy" decoding="async"><span class="visually-hidden"> View larger</span></a><figcaption>Red needs fixing, yellow is a warning, and a question mark means that the addon got no answer.</figcaption></figure>
</section>

<section class="addon-sec" id="rules" aria-labelledby="handbook-rules"><div class="addon-sec-head"><h2 id="handbook-rules">Loot rules</h2></div>
<p>These answer most questions that raiders will ask you.</p>
<ul class="addon-steps">
<li><strong>Need beats Offspec.</strong> Within each group, the highest credit wins. If credit is tied, the earlier turn wins.</li>
<li><strong>A win costs credit only if someone else in the same group wanted the item.</strong> The winner also moves to the back of the turn order.</li>
<li><strong>There are three separate lists:</strong> ordinary, prized and offspec. A prized win doesn’t hurt your place for ordinary items.</li>
<li><strong>On prized items, qualified members go before recruits.</strong> Members qualify after 6 credited raids of at least 60 minutes. A recruit’s Need still beats a qualified member’s Offspec.</li>
<li><strong>Legendary items have their own list.</strong> The addon offers them in order. Ask the Guild Master before you change anything there.</li>
</ul>
<figure class="shot shot-lead"><a class="shot-open" data-shot href="/images/handbook/standings.webp" data-base="/images/handbook/standings.webp"><img src="/images/handbook/standings.webp" width="1460" height="1203" alt="The Standings page with the three lists and each member’s credit, turn and wins" loading="lazy" decoding="async"><span class="visually-hidden"> View larger</span></a><figcaption>Standings shows all three lists. A green check under Q means qualified.</figcaption></figure>
<p>If someone asks why they lost an item, point them to <code>/loot why</code>. The full rules are at <a href="/loot-system">tigerteam.gg/loot-system</a>.</p>
</section>
</div>${shotDialogHtml}<script defer src="/scripts/addon-features.js"></script>`;
