'use strict';

class TokenBudget {
  constructor(maxIn, maxOut) {
    this.maxIn = maxIn;
    this.maxOut = maxOut;
    this.totalIn = 0;
    this.totalOut = 0;
    this.totalCached = 0;
  }

  record(usage) {
    if (!usage) {
      return { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 };
    }

    const promptTokens = usage.prompt_tokens ?? usage.input_tokens ?? 0;
    const completionTokens = usage.completion_tokens ?? usage.output_tokens ?? 0;
    const cachedTokens = usage.prompt_tokens_details?.cached_tokens ?? 0;

    this.totalIn += promptTokens;
    this.totalOut += completionTokens;
    this.totalCached += cachedTokens;

    return {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      cached_tokens: cachedTokens,
    };
  }

  check() {
    if (this.totalIn > this.maxIn) {
      throw new Error(`Input token budget exceeded: ${this.totalIn} > ${this.maxIn}`);
    }
    if (this.totalOut > this.maxOut) {
      throw new Error(`Output token budget exceeded: ${this.totalOut} > ${this.maxOut}`);
    }
  }

  summary() {
    return `in=${this.totalIn}/${this.maxIn} (cached=${this.totalCached}) out=${this.totalOut}/${this.maxOut}`;
  }
}

module.exports = { TokenBudget };
