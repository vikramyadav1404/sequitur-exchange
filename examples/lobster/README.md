# A tiny file pair in the LOBSTER format

Written by hand: the prices, times and order ids are invented and come from no market. It shows every kind
of row and every gap that real files have: orders from before the file starts (ids 900 to 902, and the
quantity of the first row), a hidden execution, a cross trade, a trading halt, and levels that leave the
three published levels and come back (124100 comes back with another size).

```bash
npm run lobster -- examples/lobster/tiny_message_3.csv examples/lobster/tiny_orderbook_3.csv --engine
```

Real files are not part of this repository, because the LOBSTER website states no licence that would allow passing
them on. [Real market data](../../docs/market-data.md#where-to-get-data) says where to get free samples.
