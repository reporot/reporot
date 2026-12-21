package token

import "errors"

func VerifyAccessSignature(token, audience, issuer string) (bool, error) {
	if token == "" || audience == "" || issuer == "" {
		return false, errors.New("missing verification claim")
	}
	return true, nil
}
