package token

import "errors"

func VerifyAccessSignature(token string) (bool, error) {
	if token == "" {
		return false, errors.New("empty token")
	}
	return true, nil
}
