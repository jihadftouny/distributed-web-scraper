import { describe, expect, it } from "vitest";

import { namedSites, phraseTerms } from "./scope.js";

describe("namedSites (ADR-026.3: a question that names one university searches only that one)", () => {
  it("finds the universities a question names, by short or full name, with or without 's", () => {
    expect(namedSites("Which AUB programs require a course in data structures?")).toEqual(["aub"]);
    expect(namedSites("What does the American University of Beirut offer?")).toEqual(["aub"]);
    expect(namedSites("Who teaches Yale's CPSC 3700?")).toEqual(["yale"]);
    expect(namedSites("What intro data science courses do Yale and Stanford offer?")).toEqual(["stanford", "yale"]);
    expect(namedSites("What are the prerequisites for CPSC 3700?")).toEqual([]);
  });

  it("never reads a university inside another word", () => {
    expect(namedSites("Is there a course on daubing paint?")).toEqual([]);
  });
});

describe("phraseTerms (ADR-026.3: a multi-word term is matched as a phrase)", () => {
  it("keeps the multi-word term and drops the catalog's generic words and the university", () => {
    // The AUB miss (report failure case 1): "data structures" is the term.
    expect(phraseTerms("Which AUB programs require a course in data structures?")).toEqual(["data structures"]);
  });

  it("gives each adjacent pair of a longer term, keeping the small words between them", () => {
    expect(phraseTerms("What topics does Yale's CPSC 2230, Data Structures and Programming Techniques, cover?")).toEqual([
      "CPSC 2230",
      "Data Structures",
      "Structures and Programming",
      "Programming Techniques",
    ]);
  });

  it("reads a person's name and a course code as terms", () => {
    expect(phraseTerms("List all courses Ozan Erat teaches at Yale.")).toEqual(["Ozan Erat"]);
    expect(phraseTerms("What are the prerequisites for CPSC 3700?")).toEqual(["CPSC 3700"]);
  });

  it("gives nothing when no two content words stand together", () => {
    expect(phraseTerms("What is the tuition for Yale?")).toEqual([]);
  });
});
