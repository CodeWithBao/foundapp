package buildinfo

import (
	"os"
	"regexp"
)

// Revision is injected with -ldflags '-X unifind-dntu/internal/buildinfo.Revision=<git SHA>'.
var Revision string
var valid = regexp.MustCompile(`^[0-9a-fA-F]{7,64}$`)

func Build() string {
	for _, v := range []string{os.Getenv("BUILD_ID"), Revision, os.Getenv("RENDER_GIT_COMMIT")} {
		if v != "" {
			if valid.MatchString(v) {
				return v
			}
			return ""
		}
	}
	return ""
}
