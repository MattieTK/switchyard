// An Express app as a function, with a rewrite in vercel.json sending /shop/* to it.
const express = require("express");

const app = express();
app.use(express.json());
app.get("/shop/orders/:id", (req, res) => res.json({ order: req.params.id, full: req.query.full ?? null }));
app.post("/shop/orders", (req, res) => res.status(201).json({ received: req.body }));

module.exports = app;
