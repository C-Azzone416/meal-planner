package macmig

import (
	"regexp"
	"strings"
)

// Ingredient is one parsed ingredient line. Every field is a literal substring of the page line:
// nothing is converted, rounded, scaled or reworded ("1 1/2", "½", "2–3", "to taste" stay as written).
type Ingredient struct {
	Raw       string // the whole line, unmodified
	Quantity  string // e.g. "1 1/2", "½", "2–3", "" if the line has none
	Unit      string // e.g. "cups", "" if none recognised
	Item      string
	Qualifier string // e.g. "to taste"
}

// Recipe is the structured result of the deterministic parser.
type Recipe struct {
	Title       string // the exact requested title that was verified on the selected page row
	Yield       string // the original yield line ("Makes 2–3 portions"), "" if none stated
	YieldFound  bool
	Ingredients []Ingredient
	Steps       []string
	Notes       []string
}

const num = `(?:\d+[ \x{a0}]+\d+/\d+|\d+/\d+|\d+[ \x{a0}]?[½¼¾⅓⅔⅛]|\d+(?:[.,]\d+)?|[½¼¾⅓⅔⅛])`

var (
	qtyRe          = regexp.MustCompile(`^(` + num + `(?:(?:[ \x{a0}]*[–—-][ \x{a0}]*|[ \x{a0}]+to[ \x{a0}]+)` + num + `)?)(?:\s+|$)`)
	startNum       = regexp.MustCompile(`^[\d½¼¾⅓⅔⅛]`)
	markerRe       = regexp.MustCompile(`^(?:\d+[.)]|[-•*])\s+`)
	sectionYieldRe = regexp.MustCompile(`(?i)^(?:yields?|servings?):`)
	yieldRe        = regexp.MustCompile(`(?i)^(?:yield:|yields:|makes\s|serves\s|servings?:)`)
	units          = map[string]bool{}
)

func init() {
	for _, u := range strings.Fields("cup cups c tsp teaspoon teaspoons tbsp tablespoon tablespoons g gram grams kg ml l liter liters litre litres oz ounce ounces lb lbs pound pounds pinch pinches clove cloves can cans stick sticks slice slices dash package packages pkg") {
		units[u] = true
	}
}

// section headers (case-insensitive, optional trailing colon)
func header(line string) string {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(line), ":"))
	switch h {
	case "ingredients":
		return "ingredients"
	case "instructions", "directions", "method", "steps", "preparation":
		return "steps"
	case "notes":
		return "notes"
	}
	return ""
}

func parseIngredient(raw string) (Ingredient, bool) {
	line := strings.TrimSpace(markerRe.ReplaceAllString(strings.TrimSpace(raw), ""))
	ing := Ingredient{Raw: raw}
	rest := line
	if m := qtyRe.FindStringSubmatch(rest); m != nil {
		ing.Quantity = m[1]
		rest = strings.TrimSpace(rest[len(m[0]):])
		if f := strings.Fields(rest); len(f) > 0 {
			if u := strings.ToLower(strings.TrimRight(f[0], ".,")); units[u] {
				ing.Unit = strings.TrimRight(f[0], ".,")
				rest = strings.TrimSpace(rest[len(f[0]):])
			}
		}
	} else if startNum.MatchString(rest) {
		return ing, false // starts like a quantity but is not one we can read literally: do not guess
	}
	for _, q := range []string{", to taste", " to taste"} {
		if len(rest) > len(q) && strings.EqualFold(rest[len(rest)-len(q):], q) {
			ing.Qualifier = rest[len(rest)-len(q)+len(q)-len("to taste"):]
			rest = strings.TrimSpace(rest[:len(rest)-len(q)])
			break
		}
	}
	ing.Item = strings.TrimSpace(strings.TrimRight(rest, ","))
	return ing, ing.Item != ""
}

// A line such as "Makes a thick batter" or "Serves well with rice" inside Ingredients, Steps or Notes is ordinary
// section content, never a yield.
//
// Parse is the deterministic, conservative recipe parser. It accepts only this shape: an optional
// yield line (Yield:/Yields:/Makes/Serves/Servings:), an "Ingredients" section of lines, an
// "Instructions"/"Directions"/"Method"/"Steps"/"Preparation" section of lines, and an optional "Notes"
// section. The title line, if repeated as the first line, is skipped. Anything else (a line before a
// header that is not the yield, a second yield line, an ingredient it cannot read literally, a missing
// section) is returned in unparsed and the caller must NOT present the result as a normalized recipe.
// No model, no network, no heuristics beyond the rules above.
func Parse(title string, blocks []string) (rec Recipe, unparsed []string, ok bool) {
	rec.Title = title
	state, haveIng, haveSteps := "", false, false
	first := true
	for _, b := range blocks {
		for _, raw := range strings.Split(b, "\n") {
			line := strings.TrimSpace(raw)
			if line == "" {
				continue
			}
			isFirst := first
			first = false
			if h := header(line); h != "" {
				state = h
				haveIng = haveIng || h == "ingredients"
				haveSteps = haveSteps || h == "steps"
				continue
			}
			if state == "" && yieldRe.MatchString(line) { // a yield is recognised only in the preamble
				if rec.YieldFound {
					unparsed = append(unparsed, raw)
				} else {
					rec.Yield, rec.YieldFound = line, true
				}
				continue
			}
			if state != "" && sectionYieldRe.MatchString(line) {
				unparsed = append(unparsed, raw) // an explicit "Yield:"/"Servings:" label inside a section: do not guess
				continue
			}
			switch state {
			case "ingredients":
				if ing, good := parseIngredient(raw); good {
					rec.Ingredients = append(rec.Ingredients, ing)
				} else {
					unparsed = append(unparsed, raw)
				}
			case "steps":
				if t := strings.TrimSpace(markerRe.ReplaceAllString(line, "")); t != "" {
					rec.Steps = append(rec.Steps, t)
				}
			case "notes":
				rec.Notes = append(rec.Notes, line)
			default:
				if isFirst && line == title {
					continue
				}
				unparsed = append(unparsed, raw)
			}
		}
	}
	ok = haveIng && haveSteps && len(rec.Ingredients) > 0 && len(rec.Steps) > 0 && len(unparsed) == 0
	return rec, unparsed, ok
}
