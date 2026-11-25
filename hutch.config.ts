// @hutch cli=0.30.0 cottontail=0.7.3
// Pins the Hutch / Electrobun toolchain. `npx electrobun <cmd>` reads this.
export default {
	scripts: {
		start: ["hutch", "electrobun", "dev"],
		dev: ["hutch", "electrobun", "dev", "--watch"],
		build: ["hutch", "electrobun", "build", "--env=stable"],
	},
	electrobun: {
		version: "2.0.7",
	},
};
