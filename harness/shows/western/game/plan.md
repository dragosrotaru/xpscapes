# The Long Trail: game master plan (secret, players must not see)

Start: Food 70, Water 70, Oxen 70, Spirit 70, 0 miles. 900 miles. Numbers clamp 0..100.
Tally flags: `mirror`, `salt`, `pepa`, `map`, `rope`, `owl`.

## People

- Dragos, Peyton: the players.
- Nettie Pruitt: 68, retired stagecoach cook, sharp tongue, hides a harmonica and a past as a card sharp.
- Buckshot Bell: 19, nervous trail guide who has "been west once" (he has only read a pamphlet).
- Others: Mother Quill (ferry, owns a goat called Senator), Lyle Vantrell (charming map seller, a cheat), the Sorrel Brothers (bandits, very bad at it), Widow Ashby (well keeper), Deacon Flint (saloon dealer).

## Secrets

- Buckshot's map is wrong about water. Learnable: his "spring" is drawn in a different ink (turn 3).
- Nettie can read a deck (turn 7): if Spirit >= 50 or players asked her about her past.
- Vantrell's map is forged: Silver Bend is on the wrong side of the river.
- Sorrel Brothers have no bullets; they are hungry.
- Widow Ashby's husband built the Ghost Pass cairns; kindness to her gets `owl` (the safe route).

## Stops (miles are where the event happens)

1. 0, Larkspur Landing (start). Load the wagon.
   A water barrels: Water +25, Oxen -10.
   B sacks of food and a ham: Food +25, Water -5.
   C Nettie's "useful things" (mirror, rope, salt, deck): flags mirror, rope, salt; Spirit +5.
2. 80, Mother Quill's ferry, river high.
   A pay 2 dollars in ham: Food -10, +80 mi.
   B ford upstream, Buckshot says: without rope Water +5 (refill), Food -20, Oxen -10; with rope Water +10, Spirit +10.
   C wait a day: Food -10, Water +10, Spirit -5.
3. 170, Buckshot's short cut: map shows a spring, in different ink (tell them).
   A short cut: +110 mi, Water -30, Oxen -15.
   B long road by the cottonwoods: +80 mi, Water +10, Food -10.
   C send Buckshot ahead: +80 mi, Water -10, he returns with a snakebite (Buckshot ok:false until stop 5 rest), Spirit -5.
4. 260, night camp, a rattlesnake in Peyton's boot.
   A shoot it: Spirit -5, Oxen -15 (stampede), slot 3.
   B Nettie's harmonica lullaby: Spirit +10 (snake leaves).
   C lift boot with a long stick and toss: with rope (lasso) Food +5 (snake stew), Spirit +5; without: Buckshot faints, Spirit -5.
5. 350, Red Mesa town. Lyle Vantrell sells a "true map".
   A buy it for food: Food -10, flag map.
   B trade a day's work: Food +15, Oxen +10, Water +20, Spirit -10.
   C saloon dance: Spirit +25, Food -10. Buckshot heals on any choice.
6. 440, Sorrel Brothers ambush.
   A stand and fight: with mirror (sun flash, they think cavalry) Spirit +15; without: Water -15, Spirit -10.
   B feed them supper: Food -20, Spirit +10, they warn about Vantrell's map and the dry wells.
   C whip the oxen: +60 mi, Oxen -25, Water -10.
7. 540, Deacon Flint's saloon tent, card game.
   A Dragos plays: Food -15, Spirit -5.
   B Peyton plays: Food +15, Spirit +10 if she bluffs (in their words); else Food -5.
   C let Nettie play: Food +25, Water +10, Spirit +15; Deacon chases them: Oxen -5.
8. 640, Bitter Wells. Widow Ashby. Salt water in the first well.
   A drink first well: Water +15, Spirit -20 (bellyache).
   B help the widow fix her pump: Food -10, Water +35, flag owl.
   C press on: +50 mi, Water -20.
9. 730, dust storm with broken wheel.
   A keep going blind: Oxen -25, Water -10.
   B circle and wait, sing: Food -10, Water -15, Spirit +5.
   C wet cloths on oxen, fix wheel now: Water -20, Oxen -5 (with rope Oxen +0), +40 mi.
10. 820, Ghost Pass.
    A Vantrell's map (only if map): wrong turn, Food -15, Water -15, Spirit -15, reveals forgery.
    B follow the stone cairns: with owl: safe, Spirit +10, +50 mi; else Water -10, +40 mi.
    C the steep straight way: Oxen -30, +60 mi; with rope Oxen -15.
11. 870, last river before Silver Bend: a last dash.
    A lighten the wagon (throw Nettie's trunk): Spirit -15, Oxen +5.
    B everyone pushes: Food -15.
    C wait for sunrise: Food -10, Water -10, Spirit +5.
    Arrive 900.

Miles not listed: advance to the next stop's mile (or a bit less on a bad choice; make up before 900).
Low supply penalty at each turn start: Food or Water < 20 = Spirit -10; Oxen < 20 = slower, extra event.

## Endings (after stop 11)

- Great arrival: average >= 55 and none under 25. Silver Bend throws a hoedown; Nettie plays. scene/wagon-wheel, slot 4, sunset.
- Hard arrival: average 30..54 or one stat under 25. Dusty, limping, a hot bath and pie. scene/campfire, slot 2, night.
- Funny failure: any two stats at 0, or average < 30. The oxen go on strike, walk into Silver Bend alone, and get elected mayor; party arrives on a mail cart. scene/high-noon, slot 1, noon.
