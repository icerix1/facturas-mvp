const bcrypt = require("bcryptjs");

function hashPassword(password) {
  const salt = bcrypt.genSaltSync(10);
  return bcrypt.hashSync(password, salt);
}

function verifyPassword(password, passwordHash) {
  try {
    return bcrypt.compareSync(password, passwordHash);
  } catch {
    return false;
  }
}

module.exports = { hashPassword, verifyPassword };

