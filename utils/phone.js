// One phone format everywhere (matches what WhatsApp sends): country code + number.
const normalizePhone = (value) => {
  let digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (digits.length === 10) digits = "91" + digits;
  return digits;
};

module.exports = { normalizePhone };
