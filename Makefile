.PHONY: typecheck lint pack test bump version/publish

typecheck:
	npm run typecheck

lint:
	npm run lint

pack:
	npm run build
	npm pack

test:
	npm test

export VERSION
bump:
	@case "$$VERSION" in \
		major|minor|patch) npm version "$$VERSION" --git-tag-version --tag-version-prefix=v ;; \
		*) echo 'Usage: make bump VERSION=major|minor|patch' >&2; exit 1 ;; \
	esac

version/publish:
	@tag=$$(node -p '"v" + require("./package.json").version') && \
		git push --atomic origin refs/heads/main "refs/tags/$$tag"
