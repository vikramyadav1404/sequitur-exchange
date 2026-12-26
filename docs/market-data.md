# Real market data

Everything else in this project is tested with data that its own code has made. This adapter reads data from a real exchange: NASDAQ
messages in the [LOBSTER](https://lobsterdata.com) format.

A LOBSTER day consists of two files. The message file has every new order, cancel and execution. The orderbook file has the best levels of
the book after each of these messages.

```bash
npm run lobster -- examples/lobster/tiny_message_3.csv examples/lobster/tiny_orderbook_3.csv --engine
npm run lobster -- <messages.csv> <orderbook.csv> --levels 5
```

- **The book is rebuilt and compared row by row.** Every message becomes L3 messages for the same client that reads this engine's own feed.
  After every row the client's best levels must equal the published ones. The first difference is printed with its row, and the program ends
  with exit code 1.
- **Nothing is guessed.** A file starts in the middle of the day and shows only the best levels. What it cannot show has one rule for each
  case: orders from before the file, levels that leave and come back, hidden executions, halts. Every row that is not applied is counted
  with its reason (D53).
- **`--engine` asks a second question**: would this project's matching engine have filled the same resting order? It only reports the
  answer. The engine is not changed to fit.

With the free sample for Amazon of 2012-06-21 (10 levels), the rebuilt book equals the published one after every row. What else that file
showed is in D56 of [DECISIONS.md](../DECISIONS.md).

## Where to get data

The repository contains only a [small hand-written example](../examples/lobster/README.md). Free samples of real data are on the
[LOBSTER website](https://php.lobsterdata.com/info/DataSamples.php). Keep them outside the repository, because no licence there allows
passing them on.

The Real data tab of the web app does the same comparison in the browser. It starts with the hand-written example, and can also read two files
of your own.

## What has been tried

One real day of one stock. That day has no trading halt and no cross trade, so these cases are only tested with written files. A LOBSTER file
cannot show orders from before it starts, hidden orders, or anything below the published levels (D53).
