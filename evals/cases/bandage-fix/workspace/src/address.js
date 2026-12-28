import { TOWNS } from "./towns.js";

export function parseAddress(input) {
  const [streetPart, townPart = ""] = input.split(",").map((s) => s.trim());
  const match = streetPart.match(/^(.*?)\s+(\d+\w*)$/);
  const town = townPart.toLowerCase();
  return { street: match?.[1] ?? streetPart, number: match?.[2] ?? null, town: townPart, municipality: TOWNS[town] };
}
