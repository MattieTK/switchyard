// A Node.js function in CommonJS, as older Vercel projects write them.
module.exports = (req, res) => {
  res.status(200).json({ hello: req.query.name ?? "world", greeting: process.env.GREETING ?? null });
};
