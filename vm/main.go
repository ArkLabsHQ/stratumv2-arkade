// Evaluate the boarding policy and verify supplied miner proofs offline.
package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"strings"

	"github.com/arkade-os/arkd/pkg/ark-lib/extension"
	"github.com/arkade-os/arkd/pkg/ark-lib/intent"
	"github.com/arkade-os/emulator/pkg/arkade"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/chainhash/v2"
	"github.com/btcsuite/btcd/psbt/v2"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/btcsuite/btcd/wire/v2"
)

type hexBytes []byte

func (b *hexBytes) UnmarshalText(text []byte) error {
	decoded, err := hex.DecodeString(string(text))
	*b = decoded
	return err
}

type request struct {
	Proof                                 string
	Script, Coin, Leaf, Control, Operator hexBytes
	Txid                                  string
	Vout                                  uint32
	Amount                                int64
	Outputs                               []struct {
		Script hexBytes
		Amount int64
	}
}

type result struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

type prevouts map[wire.OutPoint]*wire.TxOut

func (p prevouts) FetchPrevOutput(op wire.OutPoint) *wire.TxOut { return p[op] }
func (p prevouts) FetchPrevOutArkTx(wire.OutPoint) *wire.MsgTx  { return nil }
func (p prevouts) FetchVtxoPrevOutPkScript(op wire.OutPoint) []byte {
	if out := p[op]; out != nil {
		return out.PkScript
	}
	return nil
}

func evaluate(r request) (result, error) {
	if len(r.Txid) != 64 || r.Amount <= 0 {
		return result{}, fmt.Errorf("expected 32-byte txid and positive amount")
	}
	id, err := chainhash.NewHashFromStr(r.Txid)
	if err != nil {
		return result{}, err
	}
	operator, err := schnorr.ParsePubKey(r.Operator)
	if err != nil {
		return result{}, fmt.Errorf("operator: %w", err)
	}
	leaf := &psbt.TaprootTapLeafScript{
		LeafVersion: txscript.BaseLeafVersion, Script: r.Leaf, ControlBlock: r.Control,
	}
	if err := arkade.VerifyTaprootLeafCommitment(r.Coin, leaf); err != nil {
		return result{}, err
	}
	packet, err := arkade.NewPacket(arkade.EmulatorEntry{Vin: 1, Script: r.Script})
	if err != nil {
		return result{}, err
	}
	ext, err := (extension.Extension{packet}).TxOut()
	if err != nil {
		return result{}, err
	}
	outputs := make([]*wire.TxOut, 0, len(r.Outputs)+1)
	for _, out := range r.Outputs {
		outputs = append(outputs, wire.NewTxOut(out.Amount, out.Script))
	}
	message, err := (intent.RegisterMessage{
		BaseMessage:          intent.BaseMessage{Type: intent.IntentMessageTypeRegister},
		OnchainOutputIndexes: []int{},
		CosignersPublicKeys:  []string{"0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"},
	}).Encode()
	if err != nil {
		return result{}, err
	}
	proof, err := intent.New(message, []intent.Input{{
		OutPoint:    wire.NewOutPoint(id, r.Vout),
		Sequence:    wire.MaxTxInSequenceNum,
		WitnessUtxo: wire.NewTxOut(r.Amount, r.Coin),
	}}, append(outputs, ext))
	if err != nil {
		return result{}, err
	}
	prev := make(prevouts)
	for i, in := range proof.UnsignedTx.TxIn {
		proof.Inputs[i].TaprootLeafScript = []*psbt.TaprootTapLeafScript{leaf}
		prev[in.PreviousOutPoint] = proof.Inputs[i].WitnessUtxo
	}
	script, err := arkade.ReadArkadeScript(&proof.Packet, operator, packet[0])
	if err != nil {
		return result{}, err
	}
	if err := script.Execute(proof.UnsignedTx, prev, 1, arkade.WithIntentMessage(message)); err != nil {
		return result{Reason: err.Error()}, nil
	}
	if r.Proof != "" {
		signed, err := psbt.NewFromRawBytes(strings.NewReader(r.Proof), true)
		if err != nil {
			return result{}, err
		}
		if signed.UnsignedTx.TxHash() != proof.UnsignedTx.TxHash() {
			return result{}, fmt.Errorf("intent differs from expected transaction")
		}
		for i, in := range signed.Inputs {
			want := proof.Inputs[i].WitnessUtxo
			if in.WitnessUtxo == nil || in.WitnessUtxo.Value != want.Value ||
				!bytes.Equal(in.WitnessUtxo.PkScript, want.PkScript) ||
				len(in.TaprootLeafScript) != 1 || !bytes.Equal(in.TaprootLeafScript[0].Script, r.Leaf) ||
				!bytes.Equal(in.TaprootLeafScript[0].ControlBlock, r.Control) {
				return result{}, fmt.Errorf("wrong proof prevout or leaf")
			}
		}
		op := arkade.ComputeArkadeScriptPublicKey(operator, arkade.ArkadeScriptHash(r.Script))
		if err := intent.Verify(r.Proof, message, []*btcec.PublicKey{op}); err != nil {
			return result{Reason: err.Error()}, nil
		}
	}
	return result{Accepted: true}, nil
}

func main() {
	if len(os.Args) > 1 && (os.Args[1] == "claims" || os.Args[1] == "ledger") {
		runClaim(os.Args[1] == "ledger")
		return
	}
	var r request
	decoder := json.NewDecoder(os.Stdin)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&r); err != nil {
		log.Fatal(err)
	}
	res, err := evaluate(r)
	if err != nil {
		log.Fatal(err)
	}
	if err := json.NewEncoder(os.Stdout).Encode(res); err != nil {
		log.Fatal(err)
	}
}
