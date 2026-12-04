# The Official Catan (Base Game, 3–4 Players) — Rules Reference

> **Purpose.** This document is an in-my-own-words reference of the official base
> **Catan** rules (the 3–4 player edition, 2020 base rules PDF and the current
> official web rules/FAQ), collected to guide the "Catch-up to official" update of
> Crop of Catow. Catow is a fully original game with its own name and resources
> (sheep, brick, wood, peanuts, ore) — this document references the *official*
> game only as a rules reference; no copyrighted rulebook text is reproduced here
> (see `C:\Users\jake\_probe-scratch\catan-rules\` for the source PDF, which is
> **scratch-only and never belongs in this public repo**).
>
> **Sources (official):**
> - Catan — official 2020 base rules PDF: <https://catan.com/en/rules>
> - Catan — official "Game Rules" page: <https://catan.com/en/game-rules>
> - Catan — official FAQ: <https://catan.com/en/faq>
>
> All statements below are paraphrases of those sources, written in my own words.
> Where a commonly-played variant is **not** an official rule, it is marked
> **[HOUSE RULE]**.

---

## 1. Board and pieces

- The base game board has **19 hexes** arranged in a 3-4-5-4-3 rhombus, plus 9 harbor
  pieces placed on the outer coastline.
- Hex types and the resources they produce:
  - **Hills** → brick
  - **Forest** → lumber (Catow: wood)
  - **Mountains** → ore
  - **Fields** → grain (Catow: peanuts)
  - **Pasture** → wool (Catow: sheep)
  - **Desert** → nothing
- Each non-desert hex carries a **number token** (2–12). The official set has
  **18 physical tokens** with a distribution that mirrors two-dice probability:
  the tokens that come up most often (6 and 8) are printed in red, and the rare
  sums (2 and 12) are the least likely. The exact per-token counts are a physical
  property of the printed set and are **not restated here** (reconstructing the
  exact physical bag from memory is unreliable).
- **Harbors**: 9 in total — two "generic" 3:1 harbors (any resource), and seven
  special 2:1 harbors (one resource each; brick, lumber, ore, grain, and wool get
  one, with two extra resources receiving a second 2:1 harbor).
- Pieces each player builds: **roads** (sticks placed on edges), **settlements**
  (houses placed on vertices/intersections), **cities** (an upgrade of a
  settlement in the same spot), and **development cards** (knight, road builder,
  year of plenty, victory-point card).

## 2. Setup (initial placement)

- A starting player is decided (officially by rolling both dice; ties re-roll).
- **Round one:** going clockwise from the starting player, each player places
  **one settlement**, immediately followed by **one road adjoining that
  settlement**.
- **Round two:** starting with the player who went **last** in round one, each
  player places a **second settlement** and then **a second road adjoining the
  second settlement** (the second road does not need to connect to the first).
  The order is reversed so that the starting player places **second to last**.
- **Legality (the "distance rule"):** a settlement may only be placed on an
  intersection where **all adjacent intersections are unoccupied** — for
  interior vertices that means the three neighboring vertices are all empty, and
  for coastal vertices (which touch 1 or 2 neighboring vertices) all of those
  are empty. A road must attach to a settlement the player just placed.
- **No shared corners (Catow rule):** a road may never end on a corner holding
  another player's settlement or city, and a settlement may never be built on a
  corner holding another player's road — so a corner can't mix your building with
  someone else's road (and vice-versa). This is the engine's "road-ownership"
  invariant, enforced both ways.
- After the second settlement is placed, the player **collects the initial
  resources**: one resource card for **each producing hex adjacent to that
  second settlement** (typically 3–6 cards; fewer if the settlement is on the
  coast or next to the desert).
- **Number tokens** (18) are distributed across the 18 non-desert hexes; the
  desert carries none.
- **Harbors** are placed by the standard setup rule: the two generic harbors go
  on the two coastal hexes reached by counting counterclockwise from the
  desert, skipping the desert and stopping when each has met a coastal hex;
  the seven 2:1 special harbors are dealt face-down to the players (or placed
  randomly on the remaining coastal hexes in the solo/variant setups). Rules:
  no two special harbors on the same resource type, and two generic (3:1)
  harbors must not be placed on adjacent coastal hexes; players may swap
  placements if a rule is violated.
- The **robber** starts on the desert.

## 3. Turn structure

Each turn, in order:

1. **Roll the dice.** The player rolls both dice; if the total (excluding 7)
   matches a number token, every settlement/city adjacent to that hex produces.
2. **Trade** (optional): either
   - **Player-to-player:** the current player may trade with any other player,
     any combination of resources. Trades can happen while holding cards, and
     can happen between turns only if the current player is a party (you can
     never trade with the "bank" off your own turn). Declined trades are
     simply declined. No giving away resources for free, no trading
     development cards, no like-for-like trades.
   - **Bank (port):** the current player may trade resources to the bank for
     another resource:
     - Default **4:1** (four of one for one of another).
     - **3:1 generic harbor** for *any* resource.
     - **2:1 special harbor** for the matching resource only (it does not apply
       to other resources even when you're at the 3:1 generic ratio).
     - Multiple trades are allowed per turn; you can **stack** e.g. two units
       at the 2:1 ratio to get two units out (4:2).
3. **Build** (optional, any number, any order), paying the costs:
   - **Road:** 1 brick + 1 lumber (wood).
   - **Settlement:** 1 brick + 1 lumber + 1 wool (sheep) + 1 grain (peanut).
   - **City (upgrade an existing settlement in place; the settlement returns to
     the supply):** 3 ore + 2 grain.
   - **Development card:** 1 ore + 1 wool + 1 grain.
4. **Play a development card** (optional, once per turn) — see below.
5. If the **7** was rolled, the player must **move the robber** before building.

A player may also **pass** (doing nothing beyond what they already did).

## 4. Resource production

- A **settlement** produces **1** card of each resource type for each adjacent
  hex that produces that type; a **city** produces **2** of each.
- If the supply of a resource card type cannot satisfy everyone (e.g. the last
  few cards of a type are needed by two players on the same roll), **nobody**
  gets that resource that turn, *unless* the shortage affects only one player
  (in which case they still get it). This is the "shortage rule."

## 5. The 7 / Robber

- When the total is **7**, **no one produces** for that roll.
- Every player holding **more than 7 cards** must **discard half** of their
  cards (rounded down), chosen **by themselves and hidden**.
- The roller **must move the robber** to a different hex (not the one it was
  on). The new hex is **blocked** (it produces nothing).
- The roller **steals one card** from a player who has a building (settlement
  or city) adjacent to the robber's **new** hex. The roller **chooses the
  victim**; the robbed player discards a card **hidden** (face-down), and the
  robber's owner gains it. If the victim has no cards, nothing is stolen.
- The turn **continues** (the roller may still trade and build).

## 6. Development cards

The development card deck contains (exact physical counts are a property of the
printed set, not restated here):

- **Knight** (army). A knight **may be played immediately** (or held for
  later) to move the robber like a 7-roll (without the production/discard
  steps) and to steal from a player adjacent to the robber's new location. The
  knight card **stays face-up** in front of its owner (it is an "army" marker)
  and is not returned to the deck.
- **Largest Army:** the **first** player to have **3 or more** face-up knights
  earns a **2 victory-point** card (the "largest army" card). If another player
  later builds a **strictly larger** army, they steal that 2-VP card. A **tie
  does not** steal the card.
- **Road builder:** plays **two roads** (each must attach to an existing
  settlement/city) in one use; the card is consumed (never returned to the
  deck).
- **Year of plenty:** takes **two** resource cards from the supply (one at a
  time, in either order) in one use; the card is consumed.
- **Victory point (VP) card:** a **hidden** 1-VP card that counts only if it
  puts the player to 10 or more VPs (you don't reveal it otherwise).

Cards are drawn from the **top** of the deck (no peeking). A player may play at
most **one** development card per turn, and **cannot** play a card they just
bought this same turn (except the VP card, which can be played if it reaches
10).

## 7. Longest Road

- The first player to build a **continuous chain of 5 or more roads** (counting
  only the **longest branch** of any network, not the total) earns a **2
  victory-point** "longest road" card.
- If another player later builds a **longer** road, they **take** the card away
  (a 4-VP swing).
- A player can **break** an opponent's road by building a settlement on an
  unoccupied intersection that lies along it.
- If two players are **tied** for longest, the card is **set aside** (held by
  no one) until someone is **uniquely** longest (and ≥5).

## 8. Scoring and winning

- **Victory points:** settlement = 1, city = 2, Longest Road = 2, Largest Army
  = 2, VP card = 1 (each).
- Players start at **2 VPs** (from their two opening settlements).
- The first player to reach **10 VPs** wins — but only **on their own turn**
  (reaching 10 by a VP card played on your own turn, or by building a city on
  your own turn, etc.).
- On the final scoring count (some variants score at 10 and stop; base ends
  immediately when a player hits 10 on their turn).

## 9. Special rules and clarifications (FAQ)

- **First roll of the game:** if the very first roll is a **7**, the player
  **re-rolls** (no production that turn, no robber move required for the
  first-roll-7 in base; the turn continues after the re-roll). (Some editions
  treat the first 7 normally — check the specific edition.)
- **Three consecutive 7s:** **[HOUSE RULE]** — not an official base rule. Some
  groups house-rule that if three 7s are rolled in a row (across any players),
  the game re-deals / re-rolls or some other remedy. **This is not in the
  official base rules.**
- **Trade ratios** are fixed (4:1 default, 3:1 generic, 2:1 special) and cannot
  be negotiated with the bank.
- **Port stacking:** you may perform multiple bank trades per turn, and you may
  "stack" the 2:1 special ratio (e.g. pay 4 of a resource to get 2 of another
  at a matching 2:1 harbor).
- **"Adjacent" / distance rule:** see section 2 — a settlement needs all
  neighboring intersections free.
- **Road chains:** a "road" for longest-road purposes is a continuous path of
  road pieces owned by the same player; you can branch, but only the longest
  branch counts.
- **Cities:** are built by **upgrading** an existing settlement in the same spot
  (you cannot build a city on a bare intersection).
- **Robber steal:** the robber's owner **chooses** which adjacent (to the new
  robber hex) player to steal from, and the stolen card is chosen by the victim
  (hidden).

---

*End of reference. This is a paraphrase of the official Catan base rules for
the purpose of guiding the Crop of Catow "catch-up to official" feature work.
It is **not** an official Catan document, and no copyrighted rulebook text is
reproduced verbatim.*
