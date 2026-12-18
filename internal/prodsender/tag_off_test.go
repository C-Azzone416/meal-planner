//go:build !prodsender

package prodsender

import "testing"

func TestDefaultBuildHasNoTag(t *testing.T) {
	if compiledWithTag || realGates().tag {
		t.Fatal("normal build must not carry the prodsender tag")
	}
}
