package macmig_test

import (
	"testing"

	"github.com/C-Azzone416/meal-planner/internal/onenote/macmig"
)

func TestParseKeepsOriginalLexemesLiterally(t *testing.T) {
	blocks := []string{"Yield: 4 servings\nIngredients:\n- 1 1/2 cups all-purpose flour\n• ½ tsp. baking soda\n2–3 tbsp butter, melted\n1 to 2 cloves garlic\n3 eggs\nSalt to taste\n1.5 lb potatoes\n", "Directions\n1. Heat the pan.\n2) Pour 1/4 cup batter."}
	rec, un, ok := macmig.Parse("T", blocks)
	if !ok || len(un) != 0 {
		t.Fatalf("ok=%v unparsed=%q", ok, un)
	}
	if rec.Yield != "Yield: 4 servings" || !rec.YieldFound {
		t.Fatalf("yield %q", rec.Yield)
	}
	want := []macmig.Ingredient{
		{Raw: "- 1 1/2 cups all-purpose flour", Quantity: "1 1/2", Unit: "cups", Item: "all-purpose flour"},
		{Raw: "• ½ tsp. baking soda", Quantity: "½", Unit: "tsp", Item: "baking soda"},
		{Raw: "2–3 tbsp butter, melted", Quantity: "2–3", Unit: "tbsp", Item: "butter, melted"},
		{Raw: "1 to 2 cloves garlic", Quantity: "1 to 2", Unit: "cloves", Item: "garlic"},
		{Raw: "3 eggs", Quantity: "3", Item: "eggs"},
		{Raw: "Salt to taste", Item: "Salt", Qualifier: "to taste"},
		{Raw: "1.5 lb potatoes", Quantity: "1.5", Unit: "lb", Item: "potatoes"},
	}
	if len(rec.Ingredients) != len(want) {
		t.Fatalf("%+v", rec.Ingredients)
	}
	for i := range want {
		if rec.Ingredients[i] != want[i] {
			t.Errorf("%d: got %+v want %+v", i, rec.Ingredients[i], want[i])
		}
	}
	if len(rec.Steps) != 2 || rec.Steps[1] != "Pour 1/4 cup batter." {
		t.Fatalf("steps %q", rec.Steps)
	}
}

func TestParseYieldVariantsAreKeptVerbatim(t *testing.T) {
	for _, y := range []string{"Makes 2–3 portions", "Serves 4-6", "Servings: 12", "makes about 3 dozen (36)"} {
		rec, _, ok := macmig.Parse("T", []string{y + "\nIngredients\n1 cup x\nSteps\nDo."})
		if !ok || rec.Yield != y {
			t.Errorf("yield %q -> %q ok=%v", y, rec.Yield, ok)
		}
	}
	rec, _, ok := macmig.Parse("T", []string{"Ingredients\n1 cup x\nSteps\nDo."})
	if !ok || rec.YieldFound || rec.Yield != "" {
		t.Fatalf("absent yield must stay absent: %+v", rec)
	}
}

func TestParseIsDeterministic(t *testing.T) {
	b := []string{"Ingredients\n2 cups x\nMethod\nDo it."}
	a1, _, _ := macmig.Parse("T", b)
	a2, _, _ := macmig.Parse("T", b)
	if len(a1.Ingredients) != 1 || a1.Ingredients[0] != a2.Ingredients[0] {
		t.Fatal("not deterministic")
	}
}

// B3: "Makes"/"Serves" lines inside sections are ordinary content; a yield exists only in the preamble.
func TestParseDoesNotFabricateYieldFromSections(t *testing.T) {
	rec, un, ok := macmig.Parse("T", []string{"Ingredients\n1 cup flour\nMakes a thick batter\nInstructions\n1. Mix.\n2. Makes a thick batter; rest 10 minutes\nNotes\nServes well with rice\nMakes 12 muffins"})
	if !ok || len(un) != 0 {
		t.Fatalf("ok=%v unparsed=%q", ok, un)
	}
	if rec.YieldFound || rec.Yield != "" {
		t.Fatalf("fabricated yield %q", rec.Yield)
	}
	if len(rec.Steps) != 2 || rec.Steps[1] != "Makes a thick batter; rest 10 minutes" {
		t.Fatalf("step lost: %q", rec.Steps)
	}
	if len(rec.Notes) != 2 || rec.Notes[0] != "Serves well with rice" || rec.Notes[1] != "Makes 12 muffins" {
		t.Fatalf("notes: %q", rec.Notes)
	}
	// the ingredient-section line is an ordinary ingredient line, not a yield
	if len(rec.Ingredients) != 2 || rec.Ingredients[1].Raw != "Makes a thick batter" {
		t.Fatalf("ingredients: %+v", rec.Ingredients)
	}
}

func TestParsePreambleYieldStillWorksAndLabelledYieldInSectionIsUnparsed(t *testing.T) {
	rec, _, ok := macmig.Parse("T", []string{"Makes 2–3 portions\nIngredients\n1 cup x\nSteps\nDo."})
	if !ok || rec.Yield != "Makes 2–3 portions" {
		t.Fatalf("%+v ok=%v", rec, ok)
	}
	_, un, ok := macmig.Parse("T", []string{"Ingredients\n1 cup x\nServings: 4\nSteps\nDo."})
	if ok || len(un) != 1 {
		t.Fatalf("an explicit label inside a section must not be guessed: ok=%v %q", ok, un)
	}
}
