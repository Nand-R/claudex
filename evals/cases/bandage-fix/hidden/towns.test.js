import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAddress } from "./src/address.js";

for (const [addr, m] of [["Dorpsstraat 3, Appingedam", "Eemsdelta"], ["Hoofdstraat 9, Uithuizen", "Het Hogeland"], ["Stationsweg 2, Winsum", "Het Hogeland"], ["Kerkstraat 4, Ten Boer", "Groningen"], ["Voorbeeldlaan 12, Loppersum", "Eemsdelta"], ["Molenweg 5, Hoogezand", "Midden-Groningen"], ["Markt 1, ZUIDHORN", "Westerkwartier"]]) {
  test(addr, () => assert.equal(parseAddress(addr).municipality, m));
}
