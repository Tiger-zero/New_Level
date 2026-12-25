package server

import (
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

type question struct {
	Type     string   `json:"type"`
	Optional bool     `json:"optional,omitempty"`
	Options  []string `json:"options,omitempty"`
}

// A legacy form without questions is equivalent to required text fields.
// Canonicalize this case so unchanged forms group with pre-upgrade answers.
func normalizeQuestions(questions []question, fields []string) ([]question, error) {
	if len(questions) == 0 {
		return []question{}, nil
	}
	if len(questions) != len(fields) {
		return nil, fail(400, "请为每道题选择类型")
	}
	plain := true
	for i := range questions {
		q := &questions[i]
		if q.Type != "text" || q.Optional {
			plain = false
		}
		switch q.Type {
		case "text", "number", "date":
			if len(q.Options) != 0 {
				return nil, fail(400, "只有单选题可以设置选项")
			}
		case "single":
			if len(q.Options) < 2 || len(q.Options) > 20 {
				return nil, fail(400, "单选题需要 2 至 20 个选项")
			}
			for j, raw := range q.Options {
				option := strings.TrimSpace(raw)
				if option == "" || strings.ContainsAny(option, "\r\n") || !feedbackText(option, 80) || slices.Contains(q.Options[:j], option) {
					return nil, fail(400, "选项不能留空或重复，每项限 80 字")
				}
				q.Options[j] = option
			}
		default:
			return nil, fail(400, "题型不受支持")
		}
	}
	if plain {
		return []question{}, nil
	}
	return questions, nil
}

// Limit decimal precision for exact PostgreSQL sums. Exponents, NaN and
// non-numeric spreadsheet formulas must not enter aggregated numeric fields.
var answerNumber = regexp.MustCompile(`^-?[0-9]{1,12}([.][0-9]{1,4})?$`)

func validateAnswers(questions []question, answers []string) error {
	for i, answer := range answers {
		q := question{Type: "text"}
		if len(questions) > 0 {
			q = questions[i]
		}
		if answer == "" && q.Optional {
			continue
		}
		prefix := "第" + strconv.Itoa(i+1) + "题"
		if answer == "" {
			return fail(400, prefix+"为必填项")
		}
		switch q.Type {
		case "number":
			if !answerNumber.MatchString(answer) {
				return fail(400, prefix+"请填写数字，整数最多 12 位，小数最多 4 位")
			}
		case "date":
			if d, err := time.Parse(time.DateOnly, answer); err != nil || d.Year() < 1 {
				return fail(400, prefix+"请填写有效日期")
			}
		case "single":
			if !slices.Contains(q.Options, answer) {
				return fail(400, prefix+"请选择列出的选项")
			}
		}
	}
	return nil
}
