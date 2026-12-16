package main

import (
	"errors"
	"testing"

	"gallerygo/internal/search"
	"gallerygo/internal/testbudget"

	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
)

func TestNewerRuntimeCannotRegeneratePinnedProfile(t *testing.T) {
	if norm.Version == search.UnicodeVersion && cases.UnicodeVersion == search.UnicodeVersion {
		t.Skip("the installed runtime has the exact Unicode 15 generator tables")
	}
	if _, err := generate(false); !errors.Is(err, search.ErrTextVersion) {
		t.Fatalf("different runtime was allowed to regenerate the profile: %v", err)
	}
}

func TestNewerRuntimeChecksPinnedProfileLarge(t *testing.T) {
	testbudget.RequireLarge(t)
	if norm.Version == search.UnicodeVersion && cases.UnicodeVersion == search.UnicodeVersion {
		t.Skip("the installed runtime has the exact Unicode 15 generator tables")
	}
	if _, err := generate(true); err != nil {
		t.Fatalf("different runtime could not check the existing profile: %v", err)
	}
}
