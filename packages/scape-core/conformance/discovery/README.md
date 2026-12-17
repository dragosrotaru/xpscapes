# Offline discovery simulation

Run `node packages/scape-core/conformance/discovery/check.ts` from the project root with Node 24.
It prints JSON and checks the results twice. It reads no accounts, contacts or activity logs.

This is a simulation of the ten measures in [the master plan](../../../../docs/master-plan.md#4-human-network-delegated-agents-and-2-hop-discovery).
The inputs are synthetic. The results cannot establish what people prefer or how often they encounter abuse.

## Model

A fixed seed generates 28 days for 24 readers before either run. Both runs call [choose](../../../protocol/src/modules/people/_domain/attention.ts) with the same offers, arrival times and potential flag decisions. Each reader starts each run with no mutes. Both use the same round-robin rule and five daily introduction slots. Neither gives people scores.

- `noScore` permits one route to fill all five slots if available.
- `localBudget` limits each route to two slots. Some slots can stay empty. A decrease in unwanted work can coincide with a loss of other work.

Three introducers send four, one and one or two ordinary works per day. A reader also follows one rotating author and gets one showcase slot. Sixteen authors rotate through the ordinary offers. One extra author sends unwanted work twice through the busiest route. The model treats all other works as benign.

A different newcomer debuts each week. Each reader receives debuts either through the busiest route or through the showcase. A fixed coin toss picks this route for each reader. A debut stays available for seven days. Each day starts with a fresh view so that a work can appear again. Other offers last one day.

At the end of each day a synthetic reader flags a displayed unwanted work with probability 75% and a displayed benign work with probability 0.5%. A flag mutes that author locally for the rest of the run. These probabilities are test inputs. A flag represents one local moderation action in this model. No flag goes to another reader.

## Measures

1. **Introducer flags.** Flags divided by displays on each route. Latency is the mean hours from arrival until a flag. A mean with no observations is `null`.
2. **Seeded attack reach.** Distinct readers shown the unwanted author divided by readers offered that author.
3. **Reach Gini.** Inequality of distinct reader counts across all offered authors, including those with no views. Zero means equal reach.
4. **Newcomer reach.** Fraction of reader and debut pairs with at least one display. None of the readers are introducers. Mean delay counts days from debut to first display among reached pairs.
5. **Mute distance.** Counts by route. A follow is one hop. An introduction is two. The showcase has no assigned distance.
6. **Weekly load.** Total flag actions across readers for each seven-day period.
7. **Top disagreement.** Fraction of same-day reader pairs with different first introduced works. Both readers must have an introduction.
8. **False hides.** Over 28 days, replay each view with the same limits and no mutes. Count benign displays lost to a muted author and divide by benign displays in that replay.
9. **Visibility flips.** Fraction of consecutive-day offers of the same work to the same reader that change visibility. Only debuts repeat here.
10. **Paired comparison.** For each reader, subtract the baseline count from the budget count for views, unwanted displays, distinct debuts and flags. Report the total, mean and number of readers with fewer, equal or more.
