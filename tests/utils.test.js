require("./setup-env");
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  validateIdentityDocument,
  maskIdentityDocument,
  maskEmail,
  isTransientError,
  requestMayHaveSucceeded,
  normalizarTelefone,
} = require("../scr/utils");

function axiosError({ status, code } = {}) {
  const err = new Error("request failed");
  err.isAxiosError = true;
  if (code) err.code = code;
  if (status) err.response = { status, data: {} };
  return err;
}

test("valida CPF e passaporte", () => {
  assert.equal(validateIdentityDocument("529.982.247-25"), true);
  assert.equal(validateIdentityDocument("529.982.247-24"), false);
  assert.equal(validateIdentityDocument("111.111.111-11"), false);
  assert.equal(validateIdentityDocument("FZ123456"), true);
  assert.equal(validateIdentityDocument(""), false);
  assert.equal(validateIdentityDocument(null), false);
});

test("mascara documento e e-mail", () => {
  assert.equal(maskIdentityDocument("529.982.247-25"), "***.***.247-25");
  assert.equal(maskIdentityDocument("FZ123456"), "***456");
  assert.equal(maskEmail("emily.dias@heroseguros.com.br"), "em***@heroseguros.com.br");
  assert.equal(maskEmail("invalido"), "***");
});

test("isTransientError: só erros de API temporários", () => {
  assert.equal(isTransientError(axiosError({ code: "ECONNABORTED" })), true);
  assert.equal(isTransientError(axiosError({ status: 429 })), true);
  assert.equal(isTransientError(axiosError({ status: 503 })), true);
  assert.equal(isTransientError(axiosError({ status: 400 })), false);
  assert.equal(isTransientError(axiosError({ status: 404 })), false);
  assert.equal(isTransientError(new TypeError("bug")), false);
});

test("requestMayHaveSucceeded: timeout/5xx são incertos, 4xx e sem conexão não", () => {
  assert.equal(requestMayHaveSucceeded(axiosError({ code: "ECONNABORTED" })), true);
  assert.equal(requestMayHaveSucceeded(axiosError({ status: 502 })), true);
  assert.equal(requestMayHaveSucceeded(axiosError({ code: "ECONNREFUSED" })), false);
  assert.equal(requestMayHaveSucceeded(axiosError({ code: "ENOTFOUND" })), false);
  assert.equal(requestMayHaveSucceeded(axiosError({ status: 429 })), false);
  assert.equal(requestMayHaveSucceeded(axiosError({ status: 400 })), false);
  assert.equal(requestMayHaveSucceeded(new TypeError("bug")), false);
});

test("normalizarTelefone: formato do formulário (+DDI)", () => {
  assert.deepEqual(normalizarTelefone("+5551991234567"), { country: "55", number: "51991234567" });
  // DDD 55 (Santa Maria/RS) não pode ser confundido com o DDI.
  assert.deepEqual(normalizarTelefone("+5555991234567"), { country: "55", number: "55991234567" });
  assert.deepEqual(normalizarTelefone("+14155550123"), { country: "1", number: "4155550123" });
  assert.deepEqual(normalizarTelefone("+351912345678"), { country: "351", number: "912345678" });
  assert.deepEqual(normalizarTelefone("+54 9 11 2345-6789"), { country: "54", number: "91123456789" });
  assert.deepEqual(normalizarTelefone("0044 7911 123456"), { country: "44", number: "7911123456" });
});

test("normalizarTelefone: sem DDI é tratado como Brasil", () => {
  assert.deepEqual(normalizarTelefone("55991234567"), { country: "55", number: "55991234567" });
  assert.deepEqual(normalizarTelefone("(51) 99123-4567"), { country: "55", number: "51991234567" });
  assert.deepEqual(normalizarTelefone("5551991234567"), { country: "55", number: "51991234567" });
  assert.deepEqual(normalizarTelefone("555533221100"), { country: "55", number: "5533221100" });
  assert.deepEqual(normalizarTelefone("051991234567"), { country: "55", number: "51991234567" });
  assert.deepEqual(normalizarTelefone("1133221100"), { country: "55", number: "1133221100" });
});

test("normalizarTelefone: corrige DDI repetido e recusa números incompletos", () => {
  assert.deepEqual(normalizarTelefone("+555551991234567"), { country: "55", number: "51991234567" });
  assert.deepEqual(normalizarTelefone("+55051991234567"), { country: "55", number: "51991234567" });
  assert.equal(normalizarTelefone("991234567"), null);
  assert.equal(normalizarTelefone("+55 51 9912"), null);
  assert.equal(normalizarTelefone("+1 415 555"), null);
  assert.equal(normalizarTelefone("+999123456789"), null);
  assert.equal(normalizarTelefone("+"), null);
  assert.equal(normalizarTelefone(""), null);
  assert.equal(normalizarTelefone(null), null);
});
